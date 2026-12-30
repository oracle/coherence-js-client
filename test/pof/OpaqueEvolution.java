/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
package grpc.client.interop;

import com.tangosol.io.pof.*;
import com.tangosol.util.Binary;
import com.tangosol.util.ExternalizableHelper;
import java.io.IOException;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;

/** Same shared Holder schema, with a newer data version for JS typed evolution. */
@SuppressWarnings({"rawtypes", "unchecked"})
public class OpaqueEvolution {
    public static void main(String... args) {
        var context = new SimplePofContext();
        context.registerUserType(10012, OpaqueFixtures.Item.class, new PortableObjectSerializer(10012));
        context.registerUserType(10013, OpaqueFixtures.Holder.class, new PofSerializer() {
            public void serialize(PofWriter out, Object value) throws IOException {
                out.setVersionId(1);
                ((OpaqueFixtures.Holder) value).writeExternal(out);
                out.writeRemainder(null);
            }
            public Object deserialize(PofReader in) throws IOException {
                if (in.getVersionId() != 1) throw new AssertionError("data version");
                var value = new OpaqueFixtures.Holder();
                value.readExternal(in);
                in.readRemainder();
                return value;
            }
        });
        var cases = List.of("uniform-long", "tagged-record", "tagged-decimal", "uniform-record",
                "uniform-decimal", "quad", "array", "amounts", "sparse", "mapping");
        if (args.length != cases.size()) throw new IllegalArgumentException("edit count");
        for (int i = 0; i < cases.size(); i++) {
            var bytes = HexFormat.of().parseHex(args[i]);
            var expected = ExternalizableHelper.toBinary(new OpaqueFixtures.Holder("edited", cases.get(i)), context);
            if (!Arrays.equals(bytes, expected.toByteArray())) throw new AssertionError(cases.get(i) + " bytes");
            OpaqueFixtures.Holder value = ExternalizableHelper.fromBinary(new Binary(bytes), context);
            if (!"edited".equals(value.label) || value.tail == null) throw new AssertionError(cases.get(i));
        }
        System.out.println("Verified 10 typed opaque edits at data version 1");
    }
}
