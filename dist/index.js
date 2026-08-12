#!/usr/bin/env node
import * as p from "@clack/prompts";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, copyDatabase, createDatabase, databaseExists, dropDatabase, ensureSchemas, getServerMajor, listSchemas, listTables, listUserDatabases, } from "./copy-database.js";
import { addHost, addTemplate, isCredentialHost, isLegacyHost, loadConfig, removeHost, removeTemplate, renameHost, renameTemplate, } from "./lib/config.js";
import { CredentialStoreError, createCredentialRef, getCredentialStore, getDefaultCredentialStore, } from "./lib/credentials/index.js";
import { discoverToolsets, PgToolsError, selectToolset, } from "./lib/pg-tools.js";
import { ConnectionStringError, describeConnectionError, formatBytes, isValidDbName, maskConnectionString, withDatabase, } from "./utils.js";
// Databases every server has, used to run CREATE/DROP DATABASE from outside
// the database being changed.
const MAINTENANCE_DBS = ["postgres", "template1"];
function exit(code) {
    process.exit(code);
}
function readPackageVersion() {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const packageJsonPath = resolve(currentDir, "../package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    return packageJson.version ?? "unknown";
}
function printVersionIfRequested(args = process.argv.slice(2)) {
    if (args.includes("--version") || args.includes("-v")) {
        console.log(`pgcop ${readPackageVersion()}`);
        exit(0);
    }
}
function describeStore(store) {
    if (store === "keychain") {
        return "macOS Keychain";
    }
    return store;
}
function hostHint(host) {
    if (isCredentialHost(host)) {
        return `Stored in ${describeStore(host.credential.store)}`;
    }
    if (typeof host.connectionString === "string") {
        return maskConnectionString(host.connectionString);
    }
    return undefined;
}
function toErrorMessage(err, fallback) {
    if (err instanceof CredentialStoreError)
        return err.message;
    if (err instanceof Error)
        return err.message;
    return fallback;
}
async function resolveHostConnectionString(host) {
    if (isCredentialHost(host)) {
        const store = getCredentialStore(host.credential.store);
        const value = await store.get(host.credential);
        if (!value) {
            throw new CredentialStoreError("backend_error", `Saved credential not found in ${describeStore(host.credential.store)}.`);
        }
        return value;
    }
    if (typeof host.connectionString === "string") {
        return host.connectionString;
    }
    throw new CredentialStoreError("backend_error", `Connection "${host.name}" has no stored credential.`);
}
async function migrateLegacyHosts(hosts) {
    const legacyHosts = hosts.filter(isLegacyHost);
    if (legacyHosts.length === 0)
        return;
    p.log.warn(`Found ${legacyHosts.length} legacy connection(s) stored in plaintext config.`);
    const shouldMigrate = await p.confirm({
        message: "Migrate legacy connections to macOS Keychain now?",
        initialValue: true,
    });
    if (p.isCancel(shouldMigrate)) {
        p.cancel("Cancelled.");
        exit(0);
    }
    if (!shouldMigrate) {
        p.log.warn("Legacy plaintext connections were kept for now.");
        return;
    }
    let migratedCount = 0;
    for (const host of legacyHosts) {
        const ref = createCredentialRef();
        const store = getCredentialStore(ref.store);
        try {
            await store.set(ref, host.connectionString);
            try {
                await addHost({
                    name: host.name,
                    kind: "credential",
                    credential: ref,
                });
            }
            catch (cause) {
                await store.delete(ref).catch(() => undefined);
                throw cause;
            }
            migratedCount += 1;
        }
        catch (err) {
            p.log.error(`Could not migrate "${host.name}": ${toErrorMessage(err, "Unknown keychain error.")}`);
        }
    }
    if (migratedCount > 0) {
        p.log.success(`Migrated ${migratedCount}/${legacyHosts.length} connection(s) to macOS Keychain.`);
    }
    if (migratedCount < legacyHosts.length) {
        p.log.warn(`${legacyHosts.length - migratedCount} connection(s) remain in legacy plaintext format.`);
    }
}
async function manageConnections(hosts) {
    const host = await p.select({
        message: "Which connection?",
        options: hosts.map((h) => ({
            value: h.name,
            label: h.name,
            hint: hostHint(h),
        })),
    });
    if (p.isCancel(host))
        return;
    const selectedHost = hosts.find((h) => h.name === host);
    if (!selectedHost)
        return;
    const action = await p.select({
        message: `"${selectedHost.name}"`,
        options: [
            { value: "rename", label: "Rename" },
            { value: "delete", label: "Delete" },
            { value: "back", label: "Back" },
        ],
    });
    if (p.isCancel(action) || action === "back")
        return;
    if (action === "rename") {
        const newName = await p.text({
            message: "New name",
            initialValue: selectedHost.name,
            validate: (v) => (!v ? "Name is required" : undefined),
        });
        if (p.isCancel(newName))
            return;
        await renameHost(selectedHost.name, newName);
        p.log.success(`Renamed "${selectedHost.name}" -> "${newName}"`);
    }
    if (action === "delete") {
        const confirm = await p.confirm({
            message: `Delete "${selectedHost.name}"?`,
            initialValue: false,
        });
        if (p.isCancel(confirm) || !confirm)
            return;
        if (isCredentialHost(selectedHost)) {
            const store = getCredentialStore(selectedHost.credential.store);
            try {
                await store.delete(selectedHost.credential);
            }
            catch (err) {
                p.log.warn(`Removed config entry but could not delete keychain item: ${toErrorMessage(err, "Unknown keychain error.")}`);
            }
        }
        await removeHost(selectedHost.name);
        p.log.success(`Deleted "${selectedHost.name}"`);
    }
}
async function pickConnectionString(message = "Select a host", excludeConnectionString) {
    // Env var takes priority - skip host selection entirely
    if (process.env.DATABASE_URL) {
        p.log.info("Using DATABASE_URL from environment.");
        return { connectionString: process.env.DATABASE_URL, fromEnv: true };
    }
    let hasCheckedLegacyMigration = false;
    while (true) {
        const config = await loadConfig();
        if (!hasCheckedLegacyMigration) {
            await migrateLegacyHosts(config.hosts);
            hasCheckedLegacyMigration = true;
        }
        const refreshedConfig = await loadConfig();
        const selectableHosts = refreshedConfig.hosts;
        if (selectableHosts.length > 0) {
            const options = selectableHosts.map((host) => ({
                value: host.name,
                label: host.name,
                hint: hostHint(host),
            }));
            options.push({ value: "__new__", label: "Add new connection" }, { value: "__manage__", label: "Manage connections" });
            const choice = await p.select({ message, options });
            if (p.isCancel(choice)) {
                p.cancel("Cancelled.");
                exit(0);
            }
            if (choice === "__manage__") {
                await manageConnections(selectableHosts);
                continue;
            }
            if (choice !== "__new__") {
                const selectedHost = selectableHosts.find((host) => host.name === choice);
                if (!selectedHost)
                    continue;
                try {
                    const resolved = await resolveHostConnectionString(selectedHost);
                    if (excludeConnectionString && resolved === excludeConnectionString) {
                        p.log.warn("Please choose a different host than the source.");
                        continue;
                    }
                    return { connectionString: resolved, hostName: selectedHost.name };
                }
                catch (err) {
                    p.log.error(`Could not load "${selectedHost.name}": ${toErrorMessage(err, "Unknown credential-store error.")}`);
                    continue;
                }
            }
        }
        const connectionString = await p.text({
            message: "PostgreSQL connection string",
            placeholder: "postgresql://user:pass@host:5432/postgres",
            validate: (v) => {
                if (!v)
                    return "Connection string is required";
                if (!/^postgres(ql)?:\/\//.test(v)) {
                    return "Must start with postgresql:// or postgres://";
                }
                return undefined;
            },
        });
        if (p.isCancel(connectionString)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        const shouldSave = await p.confirm({
            message: "Save this connection for next time?",
        });
        if (p.isCancel(shouldSave)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        if (shouldSave) {
            const name = await p.text({
                message: "Name for this connection",
                placeholder: "production",
                validate: (v) => (!v ? "Name is required" : undefined),
            });
            if (p.isCancel(name)) {
                p.cancel("Cancelled.");
                exit(0);
            }
            const credentialRef = createCredentialRef();
            const defaultStore = getDefaultCredentialStore();
            try {
                await defaultStore.set(credentialRef, connectionString);
                try {
                    await addHost({
                        name: name,
                        kind: "credential",
                        credential: credentialRef,
                    });
                }
                catch (cause) {
                    await defaultStore.delete(credentialRef).catch(() => undefined);
                    throw cause;
                }
                p.log.success(`Saved as "${name}" in ${describeStore(defaultStore.name)}.`);
                if (!excludeConnectionString ||
                    connectionString !== excludeConnectionString) {
                    return {
                        connectionString: connectionString,
                        hostName: name,
                    };
                }
            }
            catch (err) {
                p.log.error(`Could not save "${name}": ${toErrorMessage(err, "Unknown credential-store error.")}`);
            }
        }
        if (excludeConnectionString &&
            connectionString === excludeConnectionString) {
            p.log.warn("Please enter a different host than the source.");
            continue;
        }
        return { connectionString: connectionString };
    }
}
function scopeLabel(scope) {
    if (scope.tables.length > 0)
        return `${scope.tables.length} table(s)`;
    if (scope.schemas.length > 0)
        return `${scope.schemas.length} schema(s)`;
    return "Entire database";
}
function templateHint(template) {
    const scope = scopeLabel({
        schemas: template.schemas ?? [],
        tables: template.tables ?? [],
    });
    return `${template.sourceHost}/${template.sourceDatabase} to ${template.targetHost}/${template.targetDatabase} (${scope})`;
}
async function manageTemplates(templates) {
    const choice = await p.select({
        message: "Which template?",
        options: templates.map((template, index) => ({
            value: String(index),
            label: template.name,
            hint: templateHint(template),
        })),
    });
    if (p.isCancel(choice))
        return;
    const selectedTemplate = templates[Number(choice)];
    if (!selectedTemplate)
        return;
    const action = await p.select({
        message: `"${selectedTemplate.name}"`,
        options: [
            { value: "rename", label: "Rename" },
            { value: "delete", label: "Delete" },
            { value: "back", label: "Back" },
        ],
    });
    if (p.isCancel(action) || action === "back")
        return;
    if (action === "rename") {
        const newName = await p.text({
            message: "New name",
            initialValue: selectedTemplate.name,
            validate: (v) => (!v ? "Name is required" : undefined),
        });
        if (p.isCancel(newName))
            return;
        await renameTemplate(selectedTemplate.name, newName);
        p.log.success(`Renamed "${selectedTemplate.name}" -> "${newName}"`);
    }
    if (action === "delete") {
        const confirm = await p.confirm({
            message: `Delete "${selectedTemplate.name}"?`,
            initialValue: false,
        });
        if (p.isCancel(confirm) || !confirm)
            return;
        await removeTemplate(selectedTemplate.name);
        p.log.success(`Deleted "${selectedTemplate.name}"`);
    }
}
async function pickStartAction() {
    while (true) {
        const config = await loadConfig();
        if (config.templates.length === 0) {
            return { type: "new" };
        }
        const choice = await p.select({
            message: "What do you want to copy?",
            options: [
                ...config.templates.map((template, index) => ({
                    value: `template:${index}`,
                    label: template.name,
                    hint: templateHint(template),
                })),
                { value: "__new__", label: "New copy" },
                { value: "__manage__", label: "Manage templates" },
            ],
        });
        if (p.isCancel(choice)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        if (choice === "__new__") {
            return { type: "new" };
        }
        if (choice === "__manage__") {
            await manageTemplates(config.templates);
            continue;
        }
        const index = Number(String(choice).replace("template:", ""));
        const template = config.templates[index];
        if (template) {
            return { type: "template", template };
        }
        p.log.warn("Template not found.");
    }
}
/** Connect, reporting failure in plain language, without ending the session. */
async function tryConnect(connectionString, label) {
    const spinner = p.spinner();
    spinner.start(`Connecting to ${label}...`);
    try {
        const client = await connect(connectionString);
        spinner.stop(`Connected to ${label}.`);
        return client;
    }
    catch (err) {
        spinner.stop("Connection failed.");
        p.log.error(`Could not connect to ${label}: ${describeConnectionError(err)}`);
        return null;
    }
}
async function connectClient(connectionString, label) {
    const client = await tryConnect(connectionString, label);
    if (!client) {
        exit(1);
    }
    return client;
}
/**
 * Choose a host and connect to it, letting the user pick again when the
 * connection fails. A bad saved password should not end the session.
 */
async function pickAndConnect(message, label, excludeConnectionString) {
    while (true) {
        const picked = await pickConnectionString(message, excludeConnectionString);
        const client = await tryConnect(picked.connectionString, label);
        if (client) {
            return { picked, client };
        }
        // DATABASE_URL bypasses the picker, so asking again would loop forever.
        if (picked.fromEnv) {
            p.log.error("DATABASE_URL is set, so there is nothing else to choose. Fix it or unset it.");
            exit(1);
        }
        p.log.info("Pick another connection, or add one with the right password.");
    }
}
/**
 * CREATE DATABASE and DROP DATABASE cannot run from inside the database they
 * act on, so they need a connection to a maintenance database instead.
 */
async function connectMaintenance(baseUrl) {
    const errors = [];
    for (const dbName of MAINTENANCE_DBS) {
        try {
            const client = await connect(withDatabase(baseUrl, dbName));
            return { client, dbName };
        }
        catch (err) {
            errors.push(`${dbName}: ${err instanceof Error ? err.message : err}`);
        }
    }
    p.log.error(`Could not open a maintenance connection to create or drop databases.\n${errors.join("\n")}`);
    exit(1);
}
async function pickCopyScope(sourceClient) {
    const copyMode = await p.select({
        message: "What do you want to copy?",
        options: [
            { value: "database", label: "Entire database" },
            { value: "schemas", label: "Selected schemas" },
            { value: "tables", label: "Selected tables" },
        ],
    });
    if (p.isCancel(copyMode)) {
        p.cancel("Cancelled.");
        exit(0);
    }
    if (copyMode === "database") {
        return { schemas: [], tables: [] };
    }
    const schemas = await listSchemas(sourceClient);
    if (schemas.length === 0) {
        p.log.warn("No user schemas found.");
        exit(0);
    }
    const schemaChoices = await p.multiselect({
        message: copyMode === "schemas" ? "Select schemas" : "Which schemas?",
        options: schemas.map((schema) => ({
            value: schema.name,
            label: schema.name,
            hint: `${schema.tableCount} table(s)`,
        })),
        // With one schema (the common "public only" case) preselect it so the
        // user is not forced to toggle the only option.
        initialValues: schemas.length === 1 ? [schemas[0].name] : undefined,
        required: true,
    });
    if (p.isCancel(schemaChoices)) {
        p.cancel("Cancelled.");
        exit(0);
    }
    const selectedSchemas = schemaChoices;
    if (copyMode === "schemas") {
        return { schemas: selectedSchemas, tables: [] };
    }
    const tables = await listTables(sourceClient, selectedSchemas);
    if (tables.length === 0) {
        p.log.warn("No tables found in the selected schema(s).");
        exit(0);
    }
    const tableChoices = await p.multiselect({
        message: "Select tables",
        options: tables.map((table) => ({
            value: table.qualified,
            label: table.qualified,
            hint: formatBytes(table.size),
        })),
        required: true,
    });
    if (p.isCancel(tableChoices)) {
        p.cancel("Cancelled.");
        exit(0);
    }
    return { schemas: selectedSchemas, tables: tableChoices };
}
async function pickTargetDatabase(targetClient, sourceDbName, copyTarget) {
    const targetDatabases = await listUserDatabases(targetClient);
    if (targetDatabases.length > 0) {
        const selectableTargetDatabases = copyTarget === "same"
            ? targetDatabases.filter((db) => db.name !== sourceDbName)
            : targetDatabases;
        const targetDbOptions = selectableTargetDatabases.map((db) => ({
            value: db.name,
            label: db.name,
            hint: formatBytes(db.sizeOnDisk),
        }));
        targetDbOptions.push({
            value: "__new__",
            label: "Create new database",
        });
        const targetDbChoice = await p.select({
            message: "Target database",
            options: targetDbOptions,
        });
        if (p.isCancel(targetDbChoice)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        if (targetDbChoice !== "__new__") {
            return targetDbChoice;
        }
    }
    const newDbName = await p.text({
        message: targetDatabases.length > 0 ? "New database name" : "Target database name",
        placeholder: `${sourceDbName}_copy`,
        validate: (name) => copyTarget === "same" && name === sourceDbName
            ? "Target database must be different from source database"
            : isValidDbName(name),
    });
    if (p.isCancel(newDbName)) {
        p.cancel("Cancelled.");
        exit(0);
    }
    return newDbName;
}
async function runCopy({ tools, sourceUrl, targetUrl, sourceDbName, targetDbName, scope, }) {
    const maintenance = await connectMaintenance(targetUrl);
    let clean = false;
    try {
        const exists = await databaseExists(maintenance.client, targetDbName);
        if (!exists) {
            const createSpinner = p.spinner();
            createSpinner.start(`Creating database "${targetDbName}"...`);
            try {
                await createDatabase(maintenance.client, targetDbName);
                createSpinner.stop(`Created "${targetDbName}".`);
            }
            catch (err) {
                createSpinner.stop("Could not create database.");
                p.log.error(err instanceof Error ? err.message : String(err));
                exit(1);
            }
        }
        else {
            // Dropping the database we are connected through is impossible, so
            // that option is only offered when it can actually work.
            const canDrop = targetDbName !== maintenance.dbName;
            const options = [];
            if (canDrop) {
                options.push({
                    value: "drop",
                    label: "Drop and recreate the database",
                    hint: "Removes everything in the target, including objects not in the source",
                });
            }
            options.push({
                value: "clean",
                label: "Replace matching objects only",
                hint: "Drops and recreates just what is being copied",
            }, { value: "cancel", label: "Cancel" });
            p.log.warn(`Database "${targetDbName}" already exists on the target.`);
            const choice = await p.select({
                message: "How should the existing data be handled?",
                options,
            });
            if (p.isCancel(choice) || choice === "cancel") {
                p.cancel("Cancelled.");
                exit(0);
            }
            if (choice === "drop") {
                const confirm = await p.confirm({
                    message: `Permanently drop database "${targetDbName}" and everything in it?`,
                    initialValue: false,
                });
                if (p.isCancel(confirm) || !confirm) {
                    p.cancel("Cancelled.");
                    exit(0);
                }
                const dropSpinner = p.spinner();
                dropSpinner.start(`Dropping "${targetDbName}"...`);
                try {
                    await dropDatabase(maintenance.client, targetDbName);
                    await createDatabase(maintenance.client, targetDbName);
                    dropSpinner.stop(`Recreated "${targetDbName}".`);
                }
                catch (err) {
                    dropSpinner.stop("Could not recreate database.");
                    p.log.error(err instanceof Error ? err.message : String(err));
                    exit(1);
                }
            }
            else {
                clean = true;
            }
        }
    }
    finally {
        await maintenance.client.end();
    }
    const sourceDbUrl = withDatabase(sourceUrl, sourceDbName);
    const targetDbUrl = withDatabase(targetUrl, targetDbName);
    // Selected tables arrive without their CREATE SCHEMA statements.
    if (scope.tables.length > 0) {
        const targetDbClient = await connectClient(targetDbUrl, "target");
        try {
            await ensureSchemas(targetDbClient, scope.schemas);
        }
        finally {
            await targetDbClient.end();
        }
    }
    const proceed = await p.confirm({
        message: `Copy ${scopeLabel(scope).toLowerCase()} from "${sourceDbName}" to "${targetDbName}"?`,
    });
    if (p.isCancel(proceed) || !proceed) {
        p.cancel("Cancelled.");
        exit(0);
    }
    const copySpinner = p.spinner();
    copySpinner.start("Starting copy...");
    let result;
    try {
        result = await copyDatabase({
            tools,
            sourceUrl: sourceDbUrl,
            targetUrl: targetDbUrl,
            schemas: scope.schemas.length > 0 ? scope.schemas : undefined,
            tables: scope.tables.length > 0 ? scope.tables : undefined,
            clean,
            onProgress: (message) => copySpinner.message(message),
        });
    }
    catch (err) {
        copySpinner.stop("Copy failed.");
        p.log.error(err instanceof Error ? err.message : String(err));
        exit(1);
    }
    copySpinner.stop("Copy complete.");
    for (const warning of result.warnings) {
        p.log.warn(warning);
    }
    p.log.success(`Copied ${result.tables} table(s) from "${sourceDbName}" to "${targetDbName}".`);
}
async function maybeSaveTemplate(copy) {
    if (!copy.sourceHostName || !copy.targetHostName) {
        return;
    }
    const shouldSave = await p.confirm({
        message: "Save this copy as a template?",
        initialValue: false,
    });
    if (p.isCancel(shouldSave) || !shouldSave)
        return;
    const name = await p.text({
        message: "Template name",
        placeholder: `${copy.sourceDbName} to ${copy.targetDbName}`,
        validate: (v) => (!v ? "Name is required" : undefined),
    });
    if (p.isCancel(name))
        return;
    await addTemplate({
        name: name,
        sourceHost: copy.sourceHostName,
        targetHost: copy.targetHostName,
        sourceDatabase: copy.sourceDbName,
        targetDatabase: copy.targetDbName,
        ...(copy.scope.schemas.length > 0 ? { schemas: copy.scope.schemas } : {}),
        ...(copy.scope.tables.length > 0 ? { tables: copy.scope.tables } : {}),
    });
    p.log.success(`Saved template "${name}".`);
}
/**
 * The right client version depends on both servers, so it can only be chosen
 * once they are both known.
 */
async function resolveToolset(toolsets, sourceClient, targetClient) {
    const [sourceMajor, targetMajor] = await Promise.all([
        getServerMajor(sourceClient),
        getServerMajor(targetClient),
    ]);
    const { toolset, warnings } = selectToolset(toolsets, sourceMajor, targetMajor);
    for (const warning of warnings) {
        p.log.warn(warning);
    }
    return toolset;
}
async function runInteractiveCopy(toolsets) {
    const { picked: source, client: sourceClient } = await pickAndConnect("Source host", "source");
    let targetUrl = source.connectionString;
    let targetClient = sourceClient;
    let targetHostName = source.hostName;
    try {
        const databases = await listUserDatabases(sourceClient);
        if (databases.length === 0) {
            p.log.warn("No user databases found.");
            exit(0);
        }
        const sourceDb = await p.select({
            message: "Source database",
            options: databases.map((db) => ({
                value: db.name,
                label: db.name,
                hint: formatBytes(db.sizeOnDisk),
            })),
        });
        if (p.isCancel(sourceDb)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        const sourceDbName = sourceDb;
        // Schemas and tables live inside the database, so scope selection needs a
        // connection to that database rather than to the entry-point one.
        const sourceDbClient = await connectClient(withDatabase(source.connectionString, sourceDbName), "source");
        let scope;
        try {
            scope = await pickCopyScope(sourceDbClient);
        }
        finally {
            await sourceDbClient.end();
        }
        const copyTarget = await p.select({
            message: "Copy to same host or different host?",
            options: [
                { value: "different", label: "Different host" },
                { value: "same", label: "Same host" },
            ],
        });
        if (p.isCancel(copyTarget)) {
            p.cancel("Cancelled.");
            exit(0);
        }
        if (copyTarget === "different") {
            const target = await pickAndConnect("Target host", "target", source.connectionString);
            targetHostName = target.picked.hostName;
            targetUrl = target.picked.connectionString;
            targetClient = target.client;
        }
        const tools = await resolveToolset(toolsets, sourceClient, targetClient);
        const targetDbName = await pickTargetDatabase(targetClient, sourceDbName, copyTarget);
        await runCopy({
            tools,
            sourceUrl: source.connectionString,
            targetUrl,
            sourceDbName,
            targetDbName,
            scope,
        });
        await maybeSaveTemplate({
            sourceHostName: source.hostName,
            targetHostName,
            sourceDbName,
            targetDbName,
            scope,
        });
    }
    finally {
        await sourceClient.end();
        if (targetClient !== sourceClient) {
            await targetClient.end();
        }
    }
}
async function runTemplateCopy(toolsets, template) {
    const config = await loadConfig();
    const sourceHost = config.hosts.find((host) => host.name === template.sourceHost);
    const targetHost = config.hosts.find((host) => host.name === template.targetHost);
    if (!sourceHost) {
        p.log.error(`Template source host "${template.sourceHost}" was not found.`);
        return false;
    }
    if (!targetHost) {
        p.log.error(`Template target host "${template.targetHost}" was not found.`);
        return false;
    }
    let sourceUrl;
    let targetUrl;
    try {
        sourceUrl = await resolveHostConnectionString(sourceHost);
        targetUrl = await resolveHostConnectionString(targetHost);
    }
    catch (err) {
        p.log.error(`Could not load template hosts: ${toErrorMessage(err, "Unknown credential-store error.")}`);
        return false;
    }
    if (sourceUrl === targetUrl &&
        template.sourceDatabase === template.targetDatabase) {
        p.log.error("Template source and target are the same database.");
        return false;
    }
    const sourceClient = await connectClient(sourceUrl, "source");
    let targetClient = sourceClient;
    try {
        const databases = await listUserDatabases(sourceClient);
        if (!databases.some((db) => db.name === template.sourceDatabase)) {
            p.log.error(`Template source database "${template.sourceDatabase}" was not found.`);
            return false;
        }
        const scope = {
            schemas: template.schemas ?? [],
            tables: template.tables ?? [],
        };
        if (scope.schemas.length > 0 || scope.tables.length > 0) {
            const sourceDbClient = await connectClient(withDatabase(sourceUrl, template.sourceDatabase), "source");
            try {
                const availableSchemas = (await listSchemas(sourceDbClient)).map((schema) => schema.name);
                const missingSchemas = scope.schemas.filter((schema) => !availableSchemas.includes(schema));
                if (missingSchemas.length > 0) {
                    p.log.error(`Template schema(s) not found: ${missingSchemas.join(", ")}`);
                    return false;
                }
                if (scope.tables.length > 0) {
                    const availableTables = (await listTables(sourceDbClient, scope.schemas)).map((table) => table.qualified);
                    const missingTables = scope.tables.filter((table) => !availableTables.includes(table));
                    if (missingTables.length > 0) {
                        p.log.error(`Template table(s) not found: ${missingTables.join(", ")}`);
                        return false;
                    }
                }
            }
            finally {
                await sourceDbClient.end();
            }
        }
        if (targetUrl !== sourceUrl) {
            targetClient = await connectClient(targetUrl, "target");
        }
        const tools = await resolveToolset(toolsets, sourceClient, targetClient);
        await runCopy({
            tools,
            sourceUrl,
            targetUrl,
            sourceDbName: template.sourceDatabase,
            targetDbName: template.targetDatabase,
            scope,
        });
        return true;
    }
    finally {
        await sourceClient.end();
        if (targetClient !== sourceClient) {
            await targetClient.end();
        }
    }
}
async function main() {
    p.intro("pgcop");
    let toolsets;
    try {
        toolsets = await discoverToolsets();
    }
    catch (err) {
        if (err instanceof PgToolsError) {
            p.log.error(err.message);
            p.outro("Nothing copied.");
            exit(1);
        }
        throw err;
    }
    while (true) {
        const action = await pickStartAction();
        if (action.type === "new") {
            await runInteractiveCopy(toolsets);
            break;
        }
        const completed = await runTemplateCopy(toolsets, action.template);
        if (completed) {
            break;
        }
    }
    p.outro("Done!");
}
printVersionIfRequested();
main().catch((err) => {
    if (err instanceof PgToolsError || err instanceof ConnectionStringError) {
        p.log.error(err.message);
        exit(1);
    }
    console.error(err);
    exit(1);
});
