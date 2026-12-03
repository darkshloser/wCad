# Python worker image: DXF/LandXML/OGR import-export, LOD builds, reprojection (Phase 3).
# GDAL is installed from Debian rather than built, which keeps the image reproducible and the
# build fast on an air-gapped or bandwidth-limited on-prem network.
# The Rust import geometry module (apps/workers/rust/geom → Python module `wcad_geom`), built as a
# wheel. The toolchain is copied from the official Rust image (same Debian release) rather than
# installed by a downloaded script; maturin builds the wheel (cargo fetches pyo3 from crates.io).
# The workers use it only after checking it against their Python code (wcad_workers/native.py);
# without it they run as before.
FROM python:3.12-slim-bookworm AS geom
COPY --from=rust:1-slim-bookworm /usr/local/cargo /usr/local/cargo
COPY --from=rust:1-slim-bookworm /usr/local/rustup /usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/usr/local/rustup PATH=/usr/local/cargo/bin:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir "maturin>=1.7,<2"
COPY apps/workers/rust/geom /build/geom
RUN cd /build/geom && maturin build --release --strip --compatibility linux --out /wheels

FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      gdal-bin libgdal-dev build-essential \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

COPY apps/workers/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=geom /wheels /wheels
RUN pip install --no-cache-dir /wheels/*.whl && rm -rf /wheels

COPY apps/workers ./
CMD ["python", "-m", "wcad_workers.main"]

# Development target: adds the test toolchain. Kept as a separate stage so the production image
# ships neither pytest nor hypothesis.
FROM python:3.12-slim-bookworm AS dev

RUN apt-get update && apt-get install -y --no-install-recommends \
      gdal-bin libgdal-dev build-essential \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

COPY apps/workers/requirements.txt apps/workers/requirements-dev.txt ./
RUN pip install --no-cache-dir -r requirements.txt -r requirements-dev.txt
COPY --from=geom /wheels /wheels
RUN pip install --no-cache-dir /wheels/*.whl && rm -rf /wheels

COPY apps/workers ./
CMD ["python", "-m", "wcad_workers.main"]
