/* Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl. */
package sample;
import com.tangosol.net.CacheFactory;
import com.tangosol.net.DefaultCacheServer;
import com.tangosol.net.NamedCache;
import java.io.BufferedReader;
import java.io.InputStreamReader;
public final class PagePeer {
    public static void main(String[] args) throws Exception {
        try {
            var factory = CacheFactory.getConfigurableCacheFactory();
            new DefaultCacheServer(factory).startServices();
            NamedCache<Object,Object> cache = factory.ensureCache("pager", null);
            String[] keys = {"null","one","a","b","c","d","e","last"};
            Integer[] values = {null,1,2,2,2,3,4,43};
            for (int i=0;i<keys.length;i++) cache.put(keys[i],values[i]);
            NamedCache<Object,Object> identity = factory.ensureCache("identity", null);
            identity.put(Integer.valueOf(42),null); identity.put(Long.valueOf(42),"long");
            System.out.println("READY");
            if (!"verify".equals(new BufferedReader(new InputStreamReader(System.in)).readLine())
                || cache.size()!=8 || !Integer.valueOf(43).equals(cache.get("last"))
                || !cache.containsKey("null") || cache.get("null")!=null
                || !identity.containsKey(Integer.valueOf(42)) || identity.get(Integer.valueOf(42))!=null
                || !"long".equals(identity.get(Long.valueOf(42)))) throw new AssertionError("storage readback");
            System.out.println("VERIFIED");
        } finally { CacheFactory.shutdown(); }
    }
}
