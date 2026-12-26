# All-in-One Zenvora Container:
# Node.js + Next.js Server + ffmpeg + MongoDB + MariaDB (MySQL) + Linux Rust Agent Build

FROM ubuntu:24.04 AS rust-builder
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates build-essential pkg-config libssl-dev \
    libx11-dev libxtst-dev libclang-dev clang \
    && rm -rf /var/lib/apt/lists/*
RUN curl https://sh.rustup.rs -sSf | sh -s -- -y --default-toolchain stable
ENV PATH="/root/.cargo/bin:${PATH}"
WORKDIR /build/zenvora_agent
COPY zenvora_agent/Cargo.toml zenvora_agent/Cargo.lock* ./
COPY zenvora_agent/src ./src
RUN cargo build --release || echo "Rust Linux build warning: falling back to prebuilt binary"

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3000

# Install Node.js 20, ffmpeg, MariaDB (MySQL), curl, gnupg
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates gnupg lsb-release ffmpeg \
    mariadb-server mariadb-client \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Install MongoDB Community 7.0 inside the same container
RUN curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
    gpg -o /usr/share/keyrings/mongodb-server-7.0.gpg --dearmor \
    && echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" \
    > /etc/apt/sources.list.d/mongodb-org-7.0.list \
    && apt-get update && apt-get install -y --no-install-recommends mongodb-org-server mongodb-org-shell \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node dependencies & copy app source
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

# Copy freshly built Linux agent binary from rust-builder stage (if compiled)
COPY --from=rust-builder /build/zenvora_agent/target/release/ /tmp/rust_out/
RUN if [ -f /tmp/rust_out/ZenvoraAgent ]; then \
      cp /tmp/rust_out/ZenvoraAgent /app/public/downloads/ZenvoraAgent-linux && \
      chmod +x /app/public/downloads/ZenvoraAgent-linux; \
    fi && rm -rf /tmp/rust_out

# Build Next.js production bundle
RUN npm run build

RUN chmod +x /app/docker-entrypoint.sh

EXPOSE 3000 27017 3306

VOLUME ["/data/db", "/var/lib/mysql", "/app/public/downloads"]

ENTRYPOINT ["/app/docker-entrypoint.sh"]
