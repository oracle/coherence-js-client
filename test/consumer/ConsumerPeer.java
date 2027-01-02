/*
 * Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

package sample;

import com.oracle.coherence.grpc.proxy.common.GrpcServerController;
import com.tangosol.io.pof.PofContext;
import com.tangosol.net.CacheFactory;
import com.tangosol.net.DefaultCacheServer;
import com.tangosol.net.NamedCache;
import com.tangosol.net.PartitionedService;

import java.io.BufferedReader;
import java.io.InputStreamReader;

// One stock storage member with the gRPC and Extend proxies on separate ports.
public final class ConsumerPeer {
    private static void check(boolean condition, String label) {
        if (!condition) {
            throw new AssertionError(label);
        }
    }

    public static void main(String[] args) throws Exception {
        try {
            new DefaultCacheServer(CacheFactory.getConfigurableCacheFactory()).startServices();
            var grpc = GrpcServerController.INSTANCE;
            grpc.start();
            check(grpc.getPort() == Integer.getInteger("coherence.grpc.server.port"), "gRPC port");
            NamedCache<Object, Object> parcels = CacheFactory.getCache("parcels");
            var service = (PartitionedService) parcels.getCacheService();
            check(service.getSerializer() instanceof PofContext && service.getOwnershipEnabledMembers().size() == 1
                    && CacheFactory.getCluster().getMemberSet().size() == 1, "POF storage");
            var key = new Peer.Key("shipment", 9000000001L);
            var original = new Parcel();
            original.name = "original";
            original.number = 9000000001L;
            original.department = "engineering";
            original.tracking = "AB-42";
            original.weight = 12;
            original.insured = true;
            original.destination = new Destination("Zürich");
            parcels.put(key, original);
            parcels.put("nullable", null);
            parcels.put("zero", 0);
            NamedCache<String, String> text = CacheFactory.getCache("shared-text");
            text.put("hello", "java");
            NamedCache<Peer.Associated, Long> related = CacheFactory.getCache("shared-associated");
            related.put(new Peer.Associated("north", 100L), 71L);
            System.out.println("READY");
            var input = new BufferedReader(new InputStreamReader(System.in));
            check("verify".equals(input.readLine()), "verification request");
            check(text.size() == 1 && "final".equals(text.get("hello")), "default JSON exchange");
            var updated = (Parcel) parcels.get(key);
            check(parcels.size() == 3 && parcels.containsKey("nullable") && parcels.get("nullable") == null
                    && Integer.valueOf(0).equals(parcels.get("zero")), "presence");
            check("updated".equals(updated.name) && updated.weight == 29 && updated.number == original.number
                    && updated.insured && original.department.equals(updated.department)
                    && original.tracking.equals(updated.tracking) && original.destination.equals(updated.destination),
                    "inherited and nested future fields");
            check(related.size() == 2 && Long.valueOf(73).equals(related.get(new Peer.Associated("north", 100L)))
                    && Long.valueOf(79).equals(related.get(new Peer.Associated("north", 200L))), "associated keys");
            var widths = CacheFactory.getCache("shared-widths");
            check(widths.size() == 2 && "int".equals(widths.get(42)) && "long".equals(widths.get(42L)), "widths");
            for (String name : new String[]{"from-extend", "from-grpc"}) {
                var rows = CacheFactory.getCache(name);
                check(rows.size() == 2 && Long.valueOf(9007199254740993L).equals(rows.get("wide"))
                        && Long.valueOf(2).equals(rows.get("small")), name);
            }
            check(Integer.valueOf(78).equals(CacheFactory.getCache("routes").get("lost")), "unconfirmed write");
            check(Integer.valueOf(78).equals(CacheFactory.getCache("routes").get("grpc-lost")), "unconfirmed gRPC write");
            var pages = CacheFactory.getCache("shared-pages");
            check(pages.size() == 8 && pages.containsKey("0") && pages.get("0") == null
                    && Integer.valueOf(43).equals(pages.get("7")), "numbered pages storage");
            System.out.println("VERIFIED");
        } finally {
            CacheFactory.shutdown();
        }
    }
}
