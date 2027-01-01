/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

package sample;

import com.tangosol.net.CacheFactory;
import com.tangosol.net.DefaultCacheServer;
import com.tangosol.net.topic.NamedTopic;
import com.tangosol.net.topic.Publisher;
import com.tangosol.net.topic.Subscriber;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.concurrent.TimeUnit;

// Observe the actual stored values independently of the Extend adapter.
public final class TopicPeer {
    private static void verifyCancellation(NamedTopic<Long> topic) throws Exception {
        topic.ensureSubscriberGroup("witness");
        System.out.println("READY");
        var commands = new BufferedReader(new InputStreamReader(System.in));
        if (!"applied".equals(commands.readLine()) || topic.getRemainingMessages("witness") != 1) {
            throw new AssertionError("Expected one applied offer");
        }
        System.out.println("APPLIED");
        if (!"topics".equals(commands.readLine()) || topic.getRemainingMessages("witness") != 2) {
            throw new AssertionError("Lost or repeated offer");
        }
        try (Subscriber<Long> reader = topic.createSubscriber(Subscriber.inGroup("witness"))) {
            for (long expected : new long[]{71L, 72L}) {
                var row = reader.receive().get(10, TimeUnit.SECONDS);
                if (row.getChannel() != 0 || !Long.valueOf(expected).equals(row.getValue())
                        || !row.commit().isSuccess()) {
                    throw new AssertionError("Invalid offer order");
                }
            }
        }
        if (topic.getRemainingMessages("witness") != 0) {
            throw new AssertionError("Unexpected extra messages");
        }
        System.out.println("VERIFIED");
    }

    public static void main(String[] args) throws Exception {
        try {
            var factory = CacheFactory.getConfigurableCacheFactory();
            new DefaultCacheServer(factory).startServices();
            if (args[0].equals("cancel")) {
                verifyCancellation(factory.ensureTopic("held"));
                return;
            }
            NamedTopic<Long> input = factory.ensureTopic("from-java");
            input.ensureSubscriberGroup("js");
            try (Publisher<Long> publisher = input.createPublisher(Publisher.OrderBy.id(1))) {
                publisher.publish(9007199254740997L).get(10, TimeUnit.SECONDS);
            }
            NamedTopic<Long> output = factory.ensureTopic("from-js");
            output.ensureSubscriberGroup("java");
            System.out.println("READY");
            var commands = new BufferedReader(new InputStreamReader(System.in));
            if (!"topics".equals(commands.readLine()) || input.getRemainingMessages("js") != 0
                    || output.getRemainingMessages("java") != 2) {
                throw new AssertionError("Unexpected durable positions");
            }
            try (Subscriber<Long> sub = output.createSubscriber(Subscriber.inGroup("java"))) {
                for (long expected : new long[]{9007199254740993L, 9007199254740995L}) {
                    var row = sub.receive().get(10, TimeUnit.SECONDS);
                    if (row.getChannel() != 1 || !Long.valueOf(expected).equals(row.getValue())
                            || !row.commit().isSuccess()) {
                        throw new AssertionError("Unexpected JS publication or commit");
                    }
                }
            }
            if (output.getRemainingMessages("java") != 0) {
                throw new AssertionError("Java commit did not advance the group");
            }
            System.out.println("VERIFIED");
        } finally {
            CacheFactory.shutdown();
        }
    }
}
