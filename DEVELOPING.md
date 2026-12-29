<!--
Copyright (c) 2020, 2023, Oracle and/or its affiliates.

Licensed under the Universal Permissive License v 1.0 as shown at
https://oss.oracle.com/licenses/upl.
 -->

# Developing Coherence JavaScript Client

### Requirements
* Node 26 LTS with its bundled npm. Run `nvm install` and `nvm use` from the repository root if you use nvm.
* CI also tests Node 22 and 24. The minimum is Node `22.12.0`, which satisfies Mocha's Node 22 requirement.

### Runnable NPM Scripts
* `compile` - compiles the TypeScript sources to the `lib` directory
* `clean` - removes all generated code, coverage, and documentation artifacts
* `full-clean` - runs `clean` and removes the local `node_modules` directory 
* `test` - runs the unit tests
* `test-cycle` - starts the cluster and if successful, runs the unit tests.  After the cluster will be stopped.
* `coverage` - runs the unit tests and gathers coverage metrics (results found in `coverage` directory)
* `coh-up` - starts a two-member Coherence cluster for testing/developing against
* `coh-down` - stops the previously started Coherence cluster
* `dist` - creates a test distribution for inspection prior to publish

### Project Structure
* `bin` - various shell scripts that will be called by npm
* `etc` - contains the ProtoBuff .protoc files and other various files
* `src` - TypeScript source files and related resources
* `test` - contains the library test cases in plain JavaScript

### Building the Project
* Run `npm ci` to install the locked dependencies and generate the gRPC artifacts.
  This uses `curl` and the system `tar` to unpack checksum-verified gRPC tools for the current platform.
* run `npm run compile` - this compiles the `Typescript` sources

### Running the Unit Tests
* run `npm run coh-up` - this starts a Coherence test Docker container.  This instance exposes the `grpc` port `1408` and exposes port `5005` for java debugging of the Coherence instance.  To view the JSON payloads being sent to Coherence, check the docker container log for the instance this command started.
* Run `COHERENCE_VERSION=27.01-SNAPSHOT npm test` against the default cluster. Use the same version you passed to `coh-up` when testing a released server. The snapshot rejects remote method-invocation processors by default, and the tests check for that rejection.
* run `npm run coh-down` when testing is complete and the Coherence test container is no longer needed.

The above can also be shortened to:
* `npm run test-cycle` - this will start the cluster, run test tests if the cluster start was successful, and then stop the cluster
* `npm run test-cycle-tls` - The same as `test-cycle`, but will use TLS

However, if developing new functionality or tests, the manual start of the cluster using `coh-up` may be preferred as
it avoids restarting the cluster allowing for quicker development times.

The cluster scripts default to `27.01-SNAPSHOT` and build a test image from the published Maven snapshot. Set `COHERENCE_VERSION` to test a released version.
For example:
```bash
COHERENCE_VERSION=22.06.12 npm run test-cycle
```

### Cross-client conformance

The [JS peer and Java conformance matrix](test/conformance/README.md) cover
the v0 cache API, public queues, deques, publishers and subscribers, and the [gRPC v1 transport](proto/v1/README.md)
with JSON and POF. The suite uses the release selected by the existing
matrix and runs its own isolated proxy and storage JVMs.

### Generating Documentation
* Run `npm exec typedoc` from the project root to generate the documentation in `docs` using the locked TypeDoc version.
  The npm prepare script applies the TypeDoc compatibility patch for `minimatch` 11.

### Code Style
* Currently based on https://google.github.io/styleguide/jsguide#formatting

### FAQ
* Question:  How do I use the library locally in another project for testing purposes?
> Answer: First, run `npm link` within the `coherence-js-client` project to create a global NPM reference.
> then, from the project you want to use the library with, run `npm link @oracle/coherence` which
> will install the library for use with that project
