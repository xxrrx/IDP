FROM eclipse-temurin:21-jdk-alpine AS build
WORKDIR /app
COPY src ./src
COPY test ./test
RUN mkdir classes && javac -d classes src/*.java test/*.java

FROM build AS test
RUN java -cp classes ServerTest

FROM eclipse-temurin:21-jre-alpine
ARG SOURCE_SHA=dev
ENV APP_VERSION=$SOURCE_SHA PORT=8080
WORKDIR /app
COPY --from=test /app/classes ./classes
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD java -cp classes HealthCheck
CMD ["java", "-cp", "classes", "Main"]
