FROM python:3.12-alpine AS test
WORKDIR /app
COPY src ./src
COPY tests ./tests
RUN python -m unittest discover -s tests -v

FROM python:3.12-alpine
ARG SOURCE_SHA=unknown
ENV APP_VERSION=$SOURCE_SHA
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY --from=test /app/src ./src
USER 10001:10001
EXPOSE 8080 9090
CMD ["python", "-m", "src.server"]
