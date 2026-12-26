# All-in-One Zenvora Container:
# Node.js + Next.js Server + ffmpeg + MongoDB + MariaDB (MySQL) + Linux Rust Agent + Android APK Builder (Ultra / Lite / Full)

# Stage 1: Build Linux Rust Agent binary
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

# Stage 2: Build Android APKs (Ultra Minimal, Lite, Full)
FROM ubuntu:24.04 AS android-builder
ENV DEBIAN_FRONTEND=noninteractive \
    ANDROID_HOME=/opt/android-sdk \
    PATH="/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:${PATH}"
RUN apt-get update && apt-get install -y --no-install-recommends \
    openjdk-17-jdk-headless curl unzip ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/android-sdk/cmdline-tools && \
    curl -fsSL https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -o /tmp/cmdline.zip && \
    unzip -q /tmp/cmdline.zip -d /tmp/cmdline && \
    mv /tmp/cmdline/cmdline-tools /opt/android-sdk/cmdline-tools/latest && \
    rm -rf /tmp/cmdline /tmp/cmdline.zip && \
    yes | sdkmanager --licenses >/dev/null 2>&1 || true && \
    sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0"

WORKDIR /build/android
COPY android-agent-kotlin ./
RUN chmod +x ./gradlew && \
    printf "sdk.dir=/opt/android-sdk\n" > local.properties && \
    ./gradlew --no-daemon assembleUltraRelease assembleLiteRelease assembleFullRelease || echo "Android build warning: falling back to prebuilt APKs"

# Stage 3: Final All-in-One Production Runtime
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3000 \
    ANDROID_HOME=/opt/android-sdk

# Install Node.js 20, ffmpeg, MariaDB (MySQL), zip, apksigner, curl, gnupg
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates gnupg lsb-release ffmpeg zip unzip \
    apksigner openjdk-17-jre-headless \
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

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

# Copy freshly built Linux agent binary
COPY --from=rust-builder /build/zenvora_agent/target/release/ /tmp/rust_out/
RUN if [ -f /tmp/rust_out/ZenvoraAgent ]; then \
      cp /tmp/rust_out/ZenvoraAgent /app/public/downloads/ZenvoraAgent-linux && \
      chmod +x /app/public/downloads/ZenvoraAgent-linux; \
    fi && rm -rf /tmp/rust_out

# Copy freshly built Android APKs (Ultra, Lite, Full) + zipalign tool
COPY --from=android-builder /opt/android-sdk/build-tools/35.0.0/zipalign /usr/local/bin/zipalign
COPY --from=android-builder /build/android/build/outputs/apk/ /tmp/apk_out/
RUN if [ -f /tmp/apk_out/ultra/release/android-agent-kotlin-ultra-release.apk ]; then cp /tmp/apk_out/ultra/release/android-agent-kotlin-ultra-release.apk /app/public/downloads/Zenvora-ultra.apk; fi && \
    if [ -f /tmp/apk_out/lite/release/android-agent-kotlin-lite-release.apk ]; then cp /tmp/apk_out/lite/release/android-agent-kotlin-lite-release.apk /app/public/downloads/Zenvora-lite.apk; fi && \
    if [ -f /tmp/apk_out/full/release/android-agent-kotlin-full-release.apk ]; then cp /tmp/apk_out/full/release/android-agent-kotlin-full-release.apk /app/public/downloads/Zenvora-full.apk; fi && \
    rm -rf /tmp/apk_out

RUN npm run build && chmod +x /app/docker-entrypoint.sh

EXPOSE 3000 27017 3306

VOLUME ["/data/db", "/var/lib/mysql", "/app/public/downloads"]

ENTRYPOINT ["/app/docker-entrypoint.sh"]
