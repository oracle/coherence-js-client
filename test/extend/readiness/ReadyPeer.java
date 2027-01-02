/*
 * Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

package sample;

import com.tangosol.net.CacheFactory;
import com.tangosol.net.DefaultCacheServer;
import com.tangosol.net.NamedCache;
import com.tangosol.net.PartitionedService;

import java.io.BufferedReader;
import java.io.InputStreamReader;

// Keep this peer usable on releases predating NamedCache.isReady and Topics.
public final class ReadyPeer {
    public static void main(String[] args) throws Exception {
        try {
            var factory = CacheFactory.getConfigurableCacheFactory();
            new DefaultCacheServer(factory).startServices();
            NamedCache<Object, Object> cache = factory.ensureCache("available", null);
            NamedCache<String, Integer> empty = factory.ensureCache("no-storage", null);
            if (!((PartitionedService) empty.getCacheService()).getOwnershipEnabledMembers().isEmpty()) {
                throw new AssertionError("unexpected storage owner");
            }
            cache.put("key", 42);
            var strategy = ((PartitionedService) cache.getCacheService()).getKeyPartitioningStrategy();
            int partition = strategy.getKeyPartition("nullable");
            String missing = null;
            String anchor = null;
            for (int n = 0; n < 50000 && (missing == null || anchor == null); n++) {
                String key = "absent-" + n;
                if (strategy.getKeyPartition(key) == partition) {
                    if (missing == null) missing = key;
                    else anchor = key;
                }
            }
            if (missing == null || anchor == null || cache.containsKey(missing)) {
                throw new AssertionError("missing partition discriminator");
            }
            cache.put("nullable", null);
            cache.put(anchor, "anchor");
            System.out.println("READY");
            System.out.println("KEYS " + missing + " " + anchor);

            if (!"verify".equals(new BufferedReader(new InputStreamReader(System.in)).readLine())
                    || !Integer.valueOf(43).equals(cache.get("key"))) {
                throw new AssertionError("missing client write");
            }
            if (cache.containsKey(missing) || cache.containsKey("nullable")
                    || !"anchor".equals(cache.get(anchor))
                    || !"int".equals(cache.get(Integer.valueOf(42)))
                    || !"long".equals(cache.get(Long.valueOf(42)))) {
                throw new AssertionError("key membership storage readback");
            }
            System.out.println("VERIFIED");
        } finally {
            CacheFactory.shutdown();
        }
    }
}
