import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPairGenerator;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.apache.pulsar.client.admin.PulsarAdmin;
import org.apache.pulsar.client.api.AuthenticationFactory;
import org.apache.pulsar.client.api.CompressionType;
import org.apache.pulsar.client.api.Consumer;
import org.apache.pulsar.client.api.CryptoKeyReader;
import org.apache.pulsar.client.api.EncryptionKeyInfo;
import org.apache.pulsar.client.api.MessageId;
import org.apache.pulsar.client.api.Producer;
import org.apache.pulsar.client.api.ProducerBuilder;
import org.apache.pulsar.client.api.PulsarClient;
import org.apache.pulsar.client.api.Schema;
import org.apache.pulsar.client.api.SubscriptionInitialPosition;
import org.apache.pulsar.client.api.SubscriptionType;
import org.apache.pulsar.client.api.transaction.Transaction;
import org.apache.pulsar.common.policies.data.RetentionPolicies;
import org.apache.pulsar.common.policies.data.TenantInfo;

/**
 * Fills a server of the live check with the kinds of messages only a client library writes: batches, compressed,
 * encrypted and chunked ones, transactions and schemas. It runs inside the container with the library of the image.
 */
public class Seed {
  public static class Order {
    public long id;
    public String item;
  }

  static final String IN = "persistent://acme/shop/";

  static byte[] bytes(String text) {
    return text.getBytes(StandardCharsets.UTF_8);
  }

  static ProducerBuilder<byte[]> alone(PulsarClient client, String topic) {
    return client.newProducer().topic(IN + topic).producerName("seeder").enableBatching(false);
  }

  static ProducerBuilder<byte[]> batched(PulsarClient client, String topic, int size) {
    return client.newProducer().topic(IN + topic).producerName("seeder").batchingMaxMessages(size)
        .batchingMaxPublishDelay(10, TimeUnit.SECONDS).blockIfQueueFull(true);
  }

  static void count(Producer<byte[]> producer, int many, String before) throws Exception {
    List<CompletableFuture<MessageId>> sent = new ArrayList<>();
    for (int at = 0; at < many; at++) sent.add(producer.newMessage().value(bytes(before + at)).sendAsync());
    producer.flush();
    for (CompletableFuture<MessageId> each : sent) each.get();
    producer.close();
  }

  /** The threads of the client would keep a failed run alive. */
  public static void main(String[] args) {
    try {
      fill(Files.readString(Path.of("/live/admin.token")));
      System.out.println("seeded");
      System.exit(0);
    } catch (Throwable failure) {
      failure.printStackTrace();
      System.exit(1);
    }
  }

  static void fill(String token) throws Exception {
    PulsarClient client = PulsarClient.builder().serviceUrl("pulsar://127.0.0.1:6650").enableTransaction(true)
        .authentication(AuthenticationFactory.token(token)).build();
    PulsarAdmin admin = PulsarAdmin.builder().serviceHttpUrl("http://127.0.0.1:8080")
        .authentication(AuthenticationFactory.token(token)).build();
    admin.tenants().createTenant("acme",
        TenantInfo.builder().allowedClusters(Set.of("standalone")).adminRoles(Set.of("tenant")).build());
    admin.namespaces().createNamespace("acme/shop");
    admin.namespaces().setRetention("acme/shop", new RetentionPolicies(-1, -1));

    try (Producer<byte[]> to = alone(client, "plain").create()) {
      for (int at = 0; at < 20; at++) {
        to.newMessage().key("k" + at % 4).property("n", "" + at).eventTime(1700000000000L + at)
            .value(bytes("{\"n\":" + at + "}")).send();
      }
    }
    try (Producer<byte[]> to = alone(client, "odd").create()) {
      to.newMessage().key("\u015feker").property("ad", "\u00c7i\u011fdem").value(bytes("\u015f\u20ac\ud83d\ude00")).send();
      to.newMessage().key("caf\u00e9").property("caf\u00e9", "\u00e9").value(bytes("latin 1")).send();
      to.newMessage().property("long", "x".repeat(2000)).value(bytes("long property")).send();
      to.newMessage().key("y".repeat(2000)).value(bytes("long key")).send();
      to.newMessage().keyBytes(new byte[] {0, (byte) 0xff}).value(bytes("key of bytes")).send();
      to.newMessage().key("gone").value(null).send();
      to.newMessage().key("empty").value(new byte[0]).send();
      to.newMessage().value(new byte[] {(byte) 0xff, 0, 1}).send();
    }
    try (Producer<byte[]> to = alone(client, "big").create()) {
      to.send(bytes("a".repeat(300000)));
    }
    for (CompressionType type : CompressionType.values()) {
      try (Producer<byte[]> to = batched(client, "compressed-" + type.name().toLowerCase(), 5).compressionType(type).create()) {
        count(to, 10, type + " " + "abc".repeat(100) + " ");
      }
    }
    try (Producer<byte[]> to = batched(client, "batch", 100).create()) {
      to.newMessage().value(bytes("one")).sendAsync();
      to.newMessage().key("gone").value(null).sendAsync();
      to.newMessage().value(new byte[0]).sendAsync();
      to.newMessage().keyBytes(new byte[] {0, (byte) 0xff}).value(bytes("bytes key")).sendAsync();
      to.newMessage().key("\u015feker").eventTime(1700000000123L).property("ad", "\u00c7i\u011fdem \ud83d\ude00").value(bytes("event")).sendAsync();
      to.newMessage().property("long", "x".repeat(2000)).value(bytes("prop")).sendAsync();
      to.flush();
    }
    try (Producer<byte[]> to = alone(client, "chunked").enableChunking(true).chunkMaxMessageSize(1000).create()) {
      to.newMessage().value(bytes("0123456789".repeat(350))).send();
      to.newMessage().value(bytes("small")).send();
    }
    // Chunks are cut from what is compressed, so the text is one that hardly gets smaller.
    StringBuilder mixed = new StringBuilder();
    Random random = new Random(1);
    while (mixed.length() < 3500) mixed.append((char) ('!' + random.nextInt(90)));
    try (Producer<byte[]> to = alone(client, "chunked-lz4").compressionType(CompressionType.LZ4).enableChunking(true)
        .chunkMaxMessageSize(1000).create()) {
      to.newMessage().value(bytes("before")).send();
      to.newMessage().value(bytes(mixed.toString())).send();
      to.newMessage().value(bytes("behind")).send();
    }
    KeyPairGenerator pairs = KeyPairGenerator.getInstance("RSA");
    pairs.initialize(2048);
    String pem = "-----BEGIN PUBLIC KEY-----\n"
        + Base64.getMimeEncoder(64, bytes("\n")).encodeToString(pairs.generateKeyPair().getPublic().getEncoded())
        + "\n-----END PUBLIC KEY-----\n";
    CryptoKeyReader reader = new CryptoKeyReader() {
      public EncryptionKeyInfo getPublicKey(String name, Map<String, String> metadata) {
        return new EncryptionKeyInfo(bytes(pem), metadata);
      }

      public EncryptionKeyInfo getPrivateKey(String name, Map<String, String> metadata) {
        return null;
      }
    };
    try (Producer<byte[]> to = batched(client, "encrypted", 3).addEncryptionKey("live").cryptoKeyReader(reader).create()) {
      count(to, 3, "hidden ");
    }
    try (Producer<Order> to = client.newProducer(Schema.AVRO(Order.class)).topic(IN + "orders-avro").create()) {
      Order order = new Order();
      order.id = 1;
      order.item = "\u00e7ay";
      to.send(order);
    }
    try (Producer<byte[]> to = alone(client, "txn").sendTimeout(0, TimeUnit.SECONDS).create()) {
      to.send(bytes("before"));
      Transaction committed = client.newTransaction().withTransactionTimeout(1, TimeUnit.HOURS).build().get();
      to.newMessage(committed).value(bytes("committed")).send();
      committed.commit().get();
      Transaction aborted = client.newTransaction().withTransactionTimeout(1, TimeUnit.HOURS).build().get();
      to.newMessage(aborted).value(bytes("aborted")).send();
      aborted.abort().get();
      Transaction open = client.newTransaction().withTransactionTimeout(1, TimeUnit.HOURS).build().get();
      to.newMessage(open).value(bytes("open")).send();
      to.send(bytes("behind"));
    }
    admin.topics().createPartitionedTopic(IN + "parts", 3);
    try (Producer<byte[]> to = client.newProducer().topic(IN + "parts").enableBatching(false).create()) {
      for (int at = 0; at < 30; at++) to.newMessage().key("k" + at).value(bytes("p" + at)).send();
    }
    for (String name : List.of("a%2Fb", "with space", "\u015feker", "plus+sign", "q?x=1", "%20", "a&b=c#d")) {
      try (Producer<byte[]> to = alone(client, name).create()) {
        to.send(bytes("x"));
      }
    }
    try (Consumer<byte[]> from = client.newConsumer().topic(IN + "plain").subscriptionName("billing")
        .subscriptionType(SubscriptionType.Shared).subscriptionInitialPosition(SubscriptionInitialPosition.Earliest).subscribe()) {
      for (int at = 0; at < 5; at++) from.acknowledge(from.receive());
    }
    admin.topics().createSubscription(IN + "plain", "audit/\u015f %2F", MessageId.earliest);
    count(batched(client, "batches", 7).create(), 1000, "b");
    count(alone(client, "single").create(), 3000, "s");
    for (String runtime : List.of("bun", "node")) count(batched(client, "written-" + runtime, 7).create(), 1000, "b");
    client.close();
    admin.close();
  }
}
