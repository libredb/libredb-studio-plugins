# gnmi_target of google/gnxi, built from the tarball of one commit, which is checked by SHA-256; go.sum pins its modules.
FROM golang:1.24-bookworm@sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac AS build
WORKDIR /src
ADD --checksum=sha256:d304bd0ba6195d50d9bd3576aa7b5408fd27c08c7318b56810e506b44e052312 \
    https://api.github.com/repos/google/gnxi/tarball/4d4f71267f7c620606edf2e602f84faf3f82d65e gnxi.tgz
RUN tar xzf gnxi.tgz --strip-components 1 && CGO_ENABLED=0 GOFLAGS=-p=2 go build -o /gnmi_target ./gnmi_target

FROM scratch
COPY --from=build /gnmi_target /gnmi_target
COPY --from=build /src/gnmi_target/openconfig-openflow.json /config.json
ENTRYPOINT ["/gnmi_target", "--config", "/config.json"]
