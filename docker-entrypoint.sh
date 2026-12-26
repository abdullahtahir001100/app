#!/usr/bin/env bash
set -e

mkdir -p /data/db /var/run/mysqld /var/log/mongodb
chown -R mysql:mysql /var/lib/mysql /var/run/mysqld

# 1. Start MongoDB locally inside the container
echo "[DOCKER] Starting MongoDB on 127.0.0.1:27017..."
mongod --dbpath /data/db --bind_ip 127.0.0.1 --logpath /var/log/mongodb/mongod.log --fork

# 2. Initialize & start MariaDB / MySQL locally inside the container
if [ ! -d "/var/lib/mysql/mysql" ]; then
    echo "[DOCKER] Initializing MariaDB data directory..."
    mariadb-install-db --user=mysql --datadir=/var/lib/mysql >/dev/null
fi

echo "[DOCKER] Starting MariaDB (MySQL) on 127.0.0.1:3306..."
mariadbd --user=mysql --datadir=/var/lib/mysql --bind-address=127.0.0.1 --port=3306 &
MYSQL_PID=$!

# Wait for MariaDB to accept connections
for i in $(seq 1 30); do
    if mariadb-admin ping --silent >/dev/null 2>&1; then
        break
    fi
    sleep 1
done

# Ensure 'zenvora' database and root/zenvora local access exist
mariadb -u root <<'SQL'
CREATE DATABASE IF NOT EXISTS zenvora CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER USER IF EXISTS 'root'@'localhost' IDENTIFIED VIA mysql_native_password USING PASSWORD('');
CREATE USER IF NOT EXISTS 'zenvora'@'127.0.0.1' IDENTIFIED BY 'zenvora123';
GRANT ALL PRIVILEGES ON zenvora.* TO 'zenvora'@'127.0.0.1';
CREATE USER IF NOT EXISTS 'zenvora'@'localhost' IDENTIFIED BY 'zenvora123';
GRANT ALL PRIVILEGES ON zenvora.* TO 'zenvora'@'localhost';
FLUSH PRIVILEGES;
SQL

# Default local DB env vars inside container if not already set
export MONGODB_URI="${MONGODB_URI:-mongodb://127.0.0.1:27017/zenvora}"
export MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
export MYSQL_PORT="${MYSQL_PORT:-3306}"
export MYSQL_DATABASE="${MYSQL_DATABASE:-zenvora}"
export MYSQL_USER="${MYSQL_USER:-zenvora}"
export MYSQL_PASSWORD="${MYSQL_PASSWORD:-zenvora123}"
export MYSQL_URL="${MYSQL_URL:-mysql://zenvora:zenvora123@127.0.0.1:3306/zenvora}"

# Gracefully stop DBs on container stop
cleanup() {
    echo "[DOCKER] Shutting down..."
    mongod --dbpath /data/db --shutdown >/dev/null 2>&1 || true
    kill "$MYSQL_PID" 2>/dev/null || true
    exit 0
}
trap cleanup SIGTERM SIGINT

echo "[DOCKER] Starting Zenvora Server on port ${PORT:-3000}..."
exec npm start
