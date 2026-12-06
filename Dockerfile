FROM python:3.12-slim-bookworm AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PATH="/opt/venv/bin:$PATH"
WORKDIR /app

FROM base AS build
# Some architectures build the CLD2 extension from its source distribution.
RUN apt-get update && apt-get install -y --no-install-recommends g++ && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install .

FROM base AS runtime
COPY --from=build /opt/venv /opt/venv
RUN python -c "import pycld2"
RUN groupadd --gid 10001 echooo && useradd --uid 10001 --gid echooo --no-create-home echooo
COPY pyproject.toml README.md ./
COPY src ./src
COPY web ./web
COPY config ./config
COPY deploy/cloud/create_owner.py ./deploy/cloud/create_owner.py
RUN mkdir -p /app/data && chown echooo:echooo /app/data
ENV PYTHONPATH=/app/src
USER echooo
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "echooo.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--proxy-headers", "--forwarded-allow-ips", "*"]
