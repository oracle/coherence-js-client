/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
package grpc.client.interop;

// Item from oracle/coherence-py-client@22cb3099, used only in the temporary test registry.
public final class ProcessorFixtures {
    /** A test-only binding. The application version is independent of the POF schema version. */
    public static class Item implements com.tangosol.io.pof.PortableObject, com.tangosol.util.Versionable<Integer> {
        private int score;
        private int version;
        public Item() {}
        public Item(int score, int version) { this.score = score; this.version = version; }
        public int getScore() { return score; }
        public void setScore(int value) { score = value; }
        public Integer getVersionIndicator() { return version; }
        public void incrementVersion() { version++; }
        public void readExternal(com.tangosol.io.pof.PofReader reader) throws java.io.IOException {
            score = reader.readInt(0);
            version = reader.readInt(1);
        }
        public void writeExternal(com.tangosol.io.pof.PofWriter writer) throws java.io.IOException {
            writer.writeInt(0, score);
            writer.writeInt(1, version);
        }
    }
}
