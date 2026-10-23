FROM python:3.12-alpine AS test
WORKDIR /app
COPY src ./src
COPY tests ./tests
RUN python -m unittest discover -s tests -v

FROM python:3.12-alpine
ARG SOURCE_SHA=dev
ENV APP_VERSION=$SOURCE_SHA APP_NAME=${{ values.appName }} APP_ENVIRONMENT=development PORT=8080 METRICS_PORT=9090 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY --from=test /app/src ./src
USER 10001:10001
EXPOSE 8080 9090
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD python -c "from urllib.request import urlopen; assert urlopen('http://127.0.0.1:8080/health', timeout=2).status == 200"
CMD ["python", "-m", "src.server"]
