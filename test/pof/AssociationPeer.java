/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
package grpc.client.interop;

import com.tangosol.net.ConfigurableCacheFactory;
import com.tangosol.net.NamedCache;
import com.tangosol.net.PartitionedService;
import com.tangosol.net.partition.PartitionSet;
import com.tangosol.util.ExternalizableHelper;
import com.tangosol.util.filter.AlwaysFilter;
import com.tangosol.util.filter.PartitionedFilter;

import java.util.HexFormat;

/** Partition oracle adapted from oracle/coherence-py-client #406 TypedMember. */
final class AssociationPeer {
    static String execute(ConfigurableCacheFactory factory, String[] args) {
        if (args.length != 4 || !args[1].matches("(pof|java)-association-[a-f0-9]+")) {
            throw new IllegalArgumentException(String.join(" ", args));
        }
        return route(factory.ensureCache(args[1], AssociationPeer.class.getClassLoader()), args);
    }

    private static String route(NamedCache<Object, Integer> cache, String[] args) {
        var service = (PartitionedService) cache.getCacheService();
        var strategy = service.getKeyPartitioningStrategy();
        int count = service.getPartitionCount();
        Object key = switch (args[2]) {
            case "child" -> new AssociationFixtures.Child("anchor", 9007199254740993L);
            case "routed" -> new AssociationFixtures.Routed(17, 9007199254740993L);
            case "integer" -> Integer.valueOf(1);
            case "long" -> Long.valueOf(1);
            case "string" -> "anchor";
            default -> throw new IllegalArgumentException(args[2]);
        };
        int part = strategy.getKeyPartition(key);
        if (args[3].equals("plan")) {
            StringBuilder result = new StringBuilder("INTEROP ROUTE " + part);
            for (int i = 0, n = 0; n < 3 && i < 100000; i++) {
                String candidate = "k" + i;
                if (strategy.getKeyPartition(candidate) == part) {
                    result.append(" ").append(candidate);
                    n++;
                }
            }
            for (int i = 0; i < 100000; i++) {
                String candidate = "other" + i;
                if (strategy.getKeyPartition(candidate) != part) {
                    return result + " " + candidate;
                }
            }
            throw new IllegalStateException("No other partition");
        }
        var binary = ExternalizableHelper.toBinary(key, service.getSerializer());
        int natural = binary.calculateNaturalPartition(count);
        if (args[3].equals("put")) {
            cache.put(key, 31);
        }
        if (args[3].equals("remove")) {
            cache.remove(key);
        }
        // Query each partition independently. A successful get alone would miss
        // incorrect placement if the same routing mistake were made on both sides.
        var expected = new PartitionedFilter<>(AlwaysFilter.INSTANCE(), new PartitionSet(count, part));
        var other = new PartitionedFilter<>(AlwaysFilter.INSTANCE(), new PartitionSet(count, natural));
        return "INTEROP ROUTE " + HexFormat.of().formatHex(binary.toByteArray()) + " " + part + " " + natural
                + " " + cache.get(key) + " " + cache.keySet(expected).contains(key) + " " + cache.keySet(other).contains(key);
    }
}
