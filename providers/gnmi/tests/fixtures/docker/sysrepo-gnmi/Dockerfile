# sysrepo-gnmi on sysrepo and libyang, each built from its release tarball and checked by SHA-256, with the data that
# seed-data.py writes. The server's source names TLS and password checks as still to be written, so it runs without
# either, on the loopback port the live script asks Docker for.
FROM debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake meson ninja-build pkg-config \
    libgrpc-dev libprotobuf-c-dev protobuf-c-compiler protobuf-compiler libprotobuf-dev libevent-dev libcjson-dev \
    libpcre2-dev libssl-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
ADD --checksum=sha256:c5c74f23dfda415eae932e89ec891cd66f87bc82237aed3309a0c552dbbc4672 \
    https://api.github.com/repos/vjardin/sysrepo-gnmi/tarball/1c64c4eef8838ea2bf79f5bb06cc7f2d51628787 sysrepo-gnmi.tgz
ADD --checksum=sha256:f36372e1b1b8835e8aec86f44c766b65158cc6aefb5f9352ddbc0fe2c558000a \
    https://github.com/CESNET/libyang/archive/refs/tags/v5.4.9.tar.gz libyang.tgz
ADD --checksum=sha256:0d238f78036c7a6e759493258b19c961df7645f3652daa11e11998b916840137 \
    https://github.com/sysrepo/sysrepo/archive/refs/tags/v4.5.4.tar.gz sysrepo.tgz
ADD --checksum=sha256:706f21937a48257dbda71d8c89473042bc99fcc00a9f98da3f7246a2336d6217 \
    https://api.github.com/repos/openconfig/public/tarball/v5.11.0 openconfig.tgz
RUN for name in sysrepo-gnmi libyang sysrepo openconfig; do \
      mkdir $name && tar xzf $name.tgz -C $name --strip-components 1 || exit 1; done
RUN cmake -S libyang -B libyang/b -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DENABLE_TESTS=OFF \
      -DENABLE_TOOLS=OFF && cmake --build libyang/b -j2 && cmake --install libyang/b && ldconfig
RUN cmake -S sysrepo -B sysrepo/b -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DENABLE_TESTS=OFF \
      -DENABLE_EXAMPLES=OFF -DENABLE_SYSREPO_PLUGIND=OFF -DREPO_PATH=/etc/sysrepo \
    && cmake --build sysrepo/b -j2 && cmake --install sysrepo/b && ldconfig
# Its build downloads and builds both libraries itself. They are installed above, so that step does nothing here.
RUN cd sysrepo-gnmi && printf '#!/bin/sh\ntouch "$3"\n' > build-deps.sh && mkdir -p b/deps \
    && ln -s /usr/local/include b/deps/include && ln -s /usr/local/lib b/deps/lib \
    && meson setup b -Dcesnet_version=v5 && ninja -j2 -C b gnmi_server && cp b/gnmi_server /usr/local/bin/
COPY seed.c seed-data.py *.yang ./
RUN cc -O2 -Wall seed.c -o /usr/local/bin/fixture-seed -lsysrepo -lyang
RUN mkdir yang && cp *.yang openconfig/third_party/ietf/iana-if-type.yang openconfig/third_party/ietf/ietf-interfaces.yang yang/ \
    && find openconfig/release/models -name 'openconfig-*.yang' -exec cp {} yang/ \; \
    && sysrepoctl -v2 -s yang -i yang/iana-if-type.yang -i yang/openconfig-interfaces.yang \
      -i yang/libredb-gnmi-fixture.yang -i yang/libredb-gnmi-augment.yang
# How many interfaces there are and how many characters the large leaf has: the capture asks for few, so it stays small.
ARG INTERFACES=5000
ARG LARGE=1048576
RUN python3 seed-data.py $INTERFACES $LARGE

FROM debian:trixie-slim@sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f
RUN apt-get update && apt-get install -y --no-install-recommends libgrpc29t64 libprotobuf-c1 libevent-2.1-7t64 \
    libevent-pthreads-2.1-7t64 libcjson1 libpcre2-8-0 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/ /usr/local/
COPY --from=build /etc/sysrepo/ /etc/sysrepo/
COPY --from=build /src/running.json /src/operational.json /fixture/
COPY entry.sh /usr/local/bin/
RUN ldconfig
ENTRYPOINT ["sh", "/usr/local/bin/entry.sh"]
