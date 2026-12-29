/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

package grpc.client.interop;

import com.tangosol.net.ConfigurableCacheFactory;
import com.tangosol.net.NamedCache;
import grpc.client.interop.conversion.Account;
import grpc.client.interop.conversion.LiveMemberFixture;
import grpc.client.interop.recovery.InteropBarriers;
import grpc.client.interop.recovery.InteropReferenceCache;

import java.util.TreeMap;

/** Local Java oracle for the two S2 storage services. Use the S3 reference
 * query on both, with an independent typed cache for Account exchange. */
public final class Peer {
    public static void main(String[] args) throws Exception {
        LiveMemberFixture.run(Peer::execute);
    }

    private static String execute(ConfigurableCacheFactory factory, String command) {
        String[] parts = command.split(" ");
        if (parts[0].equals("route")) {
            return AssociationPeer.execute(factory, parts);
        }
        if (parts.length < 3 || !parts[1].matches("(pof|java)-s4-[a-f0-9]+")) {
            throw new IllegalArgumentException(command);
        }
        String result = switch (parts[0]) {
            case "score" -> score(factory.ensureCache(parts[1], null), parts);
            case "account" -> account(factory.ensureCache(parts[1], null), parts);
            default -> throw new IllegalArgumentException(command);
        };
        return "INTEROP PEER " + result;
    }

    private static String score(NamedCache<String, Integer> cache, String[] p) {
        var reference = new InteropReferenceCache(cache, new InteropBarriers());
        return switch (p[2]) {
            case "put" -> String.valueOf(reference.put(p[3], Integer.parseInt(p[4])));
            case "get" -> String.valueOf(cache.get(p[3]));
            case "remove" -> String.valueOf(reference.remove(p[3]));
            case "query" -> new TreeMap<>(reference.queryGreaterThan(10)).toString();
            default -> throw new IllegalArgumentException(p[2]);
        };
    }

    private static String account(NamedCache<String, Account> cache, String[] p) {
        Account value = switch (p[2]) {
            case "put" -> cache.put(p[3], new Account("Ada", Long.parseLong(p[4]), "EUR"));
            case "get" -> cache.get(p[3]);
            case "remove" -> cache.remove(p[3]);
            default -> throw new IllegalArgumentException(p[2]);
        };
        return value == null ? "null" : value.getOwner() + " " + value.getBalance() + " " + value.getCurrency();
    }
}
