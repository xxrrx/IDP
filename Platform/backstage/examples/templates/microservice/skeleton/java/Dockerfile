FROM eclipse-temurin:21-jdk-alpine AS build
WORKDIR /app
COPY src ./src
COPY test ./test
RUN mkdir classes && javac -d classes src/Main.java test/HealthTest.java

FROM build AS test
RUN java -cp classes HealthTest

FROM eclipse-temurin:21-jre-alpine
ARG SOURCE_SHA=unknown
ENV APP_VERSION=$SOURCE_SHA
WORKDIR /app
COPY --from=test /app/classes ./classes
USER 10001:10001
EXPOSE 8080 9090
CMD ["java", "-cp", "classes", "Main"]
