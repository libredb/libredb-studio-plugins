import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Random;
import javax.jms.BytesMessage;
import javax.jms.Connection;
import javax.jms.ConnectionFactory;
import javax.jms.DeliveryMode;
import javax.jms.JMSException;
import javax.jms.MapMessage;
import javax.jms.Message;
import javax.jms.MessageConsumer;
import javax.jms.MessageProducer;
import javax.jms.Session;
import javax.jms.StreamMessage;
import javax.jms.TextMessage;

/**
 * Fills a broker with the messages of the live check, and takes them out as a consumer does. It runs in the broker's own
 * container over the image's Java (seed.ts compiles it, against jakarta.jms for ActiveMQ Classic 6).
 *
 * Seed [url] [user] [password] [command] [arguments], with further commands behind a "--".
 */
public class Seed {
  private static final String[] NO_ARGUMENT = {};
  private static Connection connection;
  private static Session session;

  public static void main(String[] args) throws Exception {
    ConnectionFactory factory =
        (ConnectionFactory) Class.forName(System.getProperty("factory")).getConstructor(String.class).newInstance(args[0]);
    connection = factory.createConnection(args[1], args[2]);
    String client = System.getProperty("client");
    if (client != null) connection.setClientID(client);
    connection.start();
    session = connection.createSession(false, Session.AUTO_ACKNOWLEDGE);
    List<String> command = new ArrayList<>();
    for (String arg : Arrays.copyOfRange(args, 3, args.length)) {
      if (arg.equals("--")) {
        run(command.toArray(NO_ARGUMENT));
        command.clear();
      } else {
        command.add(arg);
      }
    }
    run(command.toArray(NO_ARGUMENT));
    connection.close();
  }

  private static void run(String[] a) throws Exception {
    switch (a[0]) {
      case "kinds":
        kinds(a[1]);
        break;
      case "numbered":
        numbered(a[1], Integer.parseInt(a[2]), Integer.parseInt(a[3]));
        break;
      case "texts":
        texts(a[1]);
        break;
      case "text":
        producer(a[1]).send(session.createTextMessage(letters(Integer.parseInt(a[2]))));
        break;
      case "bytes":
        bytes(a[1], Integer.parseInt(a[2]));
        break;
      case "names":
        names(Arrays.copyOfRange(a, 1, a.length));
        break;
      case "brief":
        brief(a[1], Integer.parseInt(a[2]), Long.parseLong(a[3]));
        break;
      case "later":
        later(a[1], Long.parseLong(a[2]));
        break;
      case "topic":
        topic(a[1], Integer.parseInt(a[2]));
        break;
      case "durable":
        session.createDurableSubscriber(session.createTopic(a[1]), a[2], a.length > 3 ? a[3] : null, false).close();
        break;
      case "rollback":
        rollback(a[1], Integer.parseInt(a[2]));
        break;
      case "hold":
        hold(a[1], Integer.parseInt(a[2]));
        break;
      case "drain":
        drain(a[1]);
        break;
      default:
        throw new IllegalArgumentException(a[0]);
    }
  }

  private static MessageProducer producer(String queue) throws JMSException {
    return session.createProducer(session.createQueue(queue));
  }

  private static String letters(int count) {
    char[] text = new char[count];
    for (int i = 0; i < count; i++) text[i] = (char) ('a' + i % 26);
    return new String(text);
  }

  /** One message of each kind, the first with every header and a property of each type. */
  private static void kinds(String queue) throws Exception {
    MessageProducer producer = producer(queue);
    TextMessage full =
        session.createTextMessage("{\"order\":9007199254740993,\"city\":\"\u0130zmir\",\"note\":\"line\\nbreak\"}");
    full.setStringProperty("region", "eu");
    full.setStringProperty("__proto__", "a name like any other");
    full.setIntProperty("attempt", 3);
    full.setLongProperty("big", 9007199254740993L);
    full.setLongProperty("most", Long.MAX_VALUE);
    full.setDoubleProperty("price", 0.1);
    full.setFloatProperty("f", 1.5f);
    full.setBooleanProperty("paid", true);
    full.setByteProperty("b", (byte) 7);
    full.setShortProperty("sh", (short) 300);
    full.setJMSCorrelationID("corr-1");
    full.setJMSType("order.created");
    full.setJMSReplyTo(session.createQueue("answers"));
    full.setStringProperty("JMSXGroupID", "g1");
    producer.send(full, DeliveryMode.PERSISTENT, 9, 24 * 3_600_000L);

    BytesMessage binary = session.createBytesMessage();
    binary.writeBytes(new byte[] {0, 1, 2, (byte) 0xff, (byte) 0xfe, 65});
    binary.setStringProperty("region", "us");
    producer.send(binary);
    BytesMessage readable = session.createBytesMessage();
    readable.writeBytes("plain text as bytes \u00fc".getBytes("UTF-8"));
    producer.send(readable);
    producer.send(session.createBytesMessage());

    MapMessage map = session.createMapMessage();
    map.setLong("id", 9007199254740993L);
    map.setString("name", "ada");
    producer.send(map);
    StreamMessage stream = session.createStreamMessage();
    stream.writeInt(5);
    stream.writeString("x");
    producer.send(stream);
    producer.send(session.createObjectMessage(new ArrayList<String>(List.of("a", "b"))));
    producer.send(session.createMessage());
    producer.send(session.createTextMessage(""));
    producer.send(session.createTextMessage(null));
    producer.send(session.createTextMessage("<a>&\"'\u0000\u0007 \ud83d\ude00</a>"), DeliveryMode.NON_PERSISTENT, 4, 0);
  }

  /** `count` texts with a property n from 0 on. */
  private static void numbered(String queue, int count, int size) throws JMSException {
    Session many = connection.createSession(true, Session.SESSION_TRANSACTED);
    MessageProducer producer = many.createProducer(many.createQueue(queue));
    String body = letters(size);
    for (int i = 0; i < count; i++) {
      TextMessage message = many.createTextMessage(body);
      message.setIntProperty("n", i);
      producer.send(message);
      if (i % 1000 == 999) many.commit();
    }
    many.commit();
    many.close();
  }

  /** Texts around the 256 characters Artemis shows of one. */
  private static void texts(String queue) throws JMSException {
    MessageProducer producer = producer(queue);
    producer.send(session.createTextMessage(letters(256)));
    producer.send(session.createTextMessage(letters(257)));
    producer.send(session.createTextMessage(letters(255) + "\ud83d\ude00" + letters(10)));
    producer.send(session.createTextMessage("milk, + 3 more"));
  }

  private static void bytes(String queue, int count) throws JMSException {
    byte[] raw = new byte[count];
    new Random(1).nextBytes(raw);
    BytesMessage message = session.createBytesMessage();
    message.writeBytes(raw);
    producer(queue).send(message);
  }

  /** One text into a queue of each name, and why there is none where the broker takes no such name. */
  private static void names(String[] names) {
    for (String name : names) {
      try {
        producer(name).send(session.createTextMessage("in " + name));
      } catch (JMSException | RuntimeException refusal) {
        System.out.println("no queue " + name.replace("\n", "\\n") + ": " + String.valueOf(refusal.getMessage()).split("\n")[0]);
      }
    }
  }

  /** `count` messages, every other one of which is over after `millis`. */
  private static void brief(String queue, int count, long millis) throws JMSException {
    MessageProducer producer = producer(queue);
    for (int i = 0; i < count; i++) {
      producer.send(session.createTextMessage("brief " + i), DeliveryMode.PERSISTENT, 4, i % 2 == 0 ? millis : 0);
    }
  }

  private static void later(String queue, long millis) throws JMSException {
    MessageProducer producer = producer(queue);
    producer.setDeliveryDelay(millis);
    producer.send(session.createTextMessage("later"));
  }

  private static void topic(String topic, int count) throws JMSException {
    MessageProducer producer = session.createProducer(session.createTopic(topic));
    for (int i = 0; i < count; i++) producer.send(session.createTextMessage("price " + i));
  }

  /** Takes the first message `times` times and gives it back. */
  private static void rollback(String queue, int times) throws JMSException {
    Session giving = connection.createSession(true, Session.SESSION_TRANSACTED);
    MessageConsumer consumer = giving.createConsumer(giving.createQueue(queue));
    for (int i = 0; i < times; i++) {
      consumer.receive(3_000);
      giving.rollback();
    }
    giving.close();
  }

  /** Takes `count` messages and acknowledges none, until its process ends. */
  private static void hold(String queue, int count) throws Exception {
    Session holding = connection.createSession(false, Session.CLIENT_ACKNOWLEDGE);
    MessageConsumer consumer = holding.createConsumer(holding.createQueue(queue));
    for (int i = 0; i < count; i++) consumer.receive(3_000);
    Thread.sleep(3_600_000);
  }

  /** What a consumer gets of a queue, one line for each message, without what differs from one queue to another. */
  private static void drain(String queue) throws JMSException {
    MessageConsumer consumer = session.createConsumer(session.createQueue(queue));
    for (Message message = consumer.receive(1_500); message != null; message = consumer.receive(1_500)) {
      System.out.println(
          message.getClass().getSimpleName()
              + " n=" + message.getObjectProperty("n")
              + " redelivered=" + message.getJMSRedelivered()
              + " count=" + message.getObjectProperty("JMSXDeliveryCount")
              + " priority=" + message.getJMSPriority()
              + (message instanceof TextMessage ? " " + ((TextMessage) message).getText() : ""));
    }
  }
}
