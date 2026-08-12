#!/bin/sh
set -e

REPO="lnmunhoz/pgcop"
BRANCH="release"
INSTALL_DIR="$HOME/.pgcop-cli"

echo "Installing pgcop..."

# Check prerequisites
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required but not installed. Install Node.js first: https://nodejs.org"
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but not installed."
  exit 1
fi

# Clean previous install
rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR"

# Download and extract repo tarball
TARBALL_URL="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
echo "Downloading from $TARBALL_URL..."
curl -fsSL "$TARBALL_URL" | tar -xz --strip-components=1 -C "$INSTALL_DIR" "pgcop-$BRANCH"

# Install production dependencies only (dist is pre-built)
cd "$INSTALL_DIR"
npm install --production --ignore-scripts

# Determine bin directory
BIN_DIR="/usr/local/bin"
if [ ! -w "$BIN_DIR" ]; then
  BIN_DIR="$HOME/.local/bin"
  mkdir -p "$BIN_DIR"
fi

# Create symlink
ln -sf "$INSTALL_DIR/dist/index.js" "$BIN_DIR/pgcop"
chmod +x "$INSTALL_DIR/dist/index.js"

# Check if bin dir is in PATH
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo ""
    echo "Warning: $BIN_DIR is not in your PATH."
    echo "Add it by running:"
    echo "  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.bashrc"
    echo "  source ~/.bashrc"
    ;;
esac

# pgcop shells out to these; warn now rather than at copy time
if ! command -v pg_dump >/dev/null 2>&1; then
  echo ""
  echo "Note: pg_dump was not found on your PATH."
  echo "pgcop also looks in Homebrew and Postgres.app locations, but if it"
  echo "cannot find the client tools, install them:"
  case "$(uname -s)" in
    Darwin) echo "  brew install libpq && brew link --force libpq" ;;
    *)      echo "  install your distribution's postgresql-client package" ;;
  esac
fi

echo ""
echo "pgcop installed successfully!"
echo "Run 'pgcop' to get started."
echo ""
echo "To uninstall:"
echo "  rm -rf ~/.pgcop-cli && rm $BIN_DIR/pgcop"
