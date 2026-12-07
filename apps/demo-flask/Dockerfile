FROM python:3.12-slim

WORKDIR /app
COPY requirements.txt .
# opentelemetry-bootstrap installe les instrumentations des paquets détectés (flask, requests, logging…)
RUN pip install --no-cache-dir -r requirements.txt \
 && opentelemetry-bootstrap -a install

COPY app.py .

ENV PYTHONUNBUFFERED=1 \
    OTEL_SERVICE_NAME=demo-flask \
    OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317 \
    OTEL_EXPORTER_OTLP_PROTOCOL=grpc \
    OTEL_TRACES_EXPORTER=otlp \
    OTEL_METRICS_EXPORTER=otlp \
    OTEL_LOGS_EXPORTER=otlp
# Les logs Python partent en OTLP via opentelemetry-instrumentation-logging (installé par bootstrap).
# Ne pas définir OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED : obsolète, il désactive cet export.

EXPOSE 5000
USER 65534
CMD ["opentelemetry-instrument", "python", "app.py"]
