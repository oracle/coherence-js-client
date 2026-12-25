# Copyright (c) 2026, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

FROM maven:3.9-eclipse-temurin-25 AS dependencies
ARG COHERENCE_VERSION
WORKDIR /build
COPY pom.xml .
RUN mvn -B -U --no-transfer-progress org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies \
    -Dcoherence.version="${COHERENCE_VERSION}" -DincludeScope=runtime -DoutputDirectory=/app/lib

FROM eclipse-temurin:25-jre
COPY --from=dependencies /app/lib /app/lib
ARG COHERENCE_UID=10001
ARG COHERENCE_GID=10001
WORKDIR /tmp
USER ${COHERENCE_UID}:${COHERENCE_GID}
ENTRYPOINT ["java", "-cp", "/app/lib/*", \
    "-Djava.net.preferIPv4Stack=true", "-Dcoherence.cluster=coherence-js-client-test", \
    "-Dcoherence.grpc.server.port=1408", "-Dcoherence.health.http.port=6676", \
    "@/args/jvm-args.txt", "com.tangosol.net.Coherence"]
