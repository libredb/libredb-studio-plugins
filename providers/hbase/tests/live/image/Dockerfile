# One standalone HBase with its REST server, from Apache's release archive, since the project publishes no image.
# The archive comes from a build context of its own (stack.ts), and its published SHA-512 is checked before it is unpacked.
FROM eclipse-temurin:17-jre-noble@sha256:f6a19c1962bad247c71c7a265ea3bd4798a09791fd09b5b43ef91cca6c70902e
ARG VERSION
ARG SHA512
COPY --from=archives hbase-${VERSION}-bin.tar.gz /tmp/hbase.tar.gz
RUN echo "${SHA512}  /tmp/hbase.tar.gz" | sha512sum -c - \
 && mkdir /opt/hbase && tar xzf /tmp/hbase.tar.gz -C /opt/hbase --strip-components=1 --exclude='*/docs/*' \
 && rm /tmp/hbase.tar.gz && useradd -r -d /opt/hbase hbase && mkdir /data && chown -R hbase /data /opt/hbase
COPY hbase-site.xml /opt/hbase/conf/hbase-site.xml
COPY start.sh /start.sh
USER hbase
ENTRYPOINT ["/bin/bash", "/start.sh"]
