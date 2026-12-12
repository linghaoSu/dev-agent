# Loaded by the disposable reference fixture after the ordinary router is ready.
start_preparer_ingress() {
  local receipt=$1 layout=$2
  local repository=localhost:5001/reference-vue-index/atenet
  local identity=spiffe://example.invalid/reference-preparer
  local digest received
  digest=$(jq -er '.manifestDigest | select(test("^sha256:[a-f0-9]{64}$"))' "$layout/atenet.oci.json")
  skopeo copy --preserve-digests --dest-tls-verify=false "oci:$layout/oci/atenet" "docker://$repository:verified"
  received=$(skopeo inspect --tls-verify=false --raw "docker://$repository@$digest" | sha256sum | cut -d ' ' -f 1)
  [[ "$digest" == "sha256:$received" ]]

  SUBSTRATE_PREPARER_TLS_DIR=$(mktemp -d "$RUNNER_TEMP/reference-preparer.XXXXXX")
  export SUBSTRATE_PREPARER_TLS_DIR
  (
    umask 077
    cd "$SUBSTRATE_PREPARER_TLS_DIR"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
      -subj '/CN=Reference Ingress Fixture CA' -addext 'basicConstraints=critical,CA:TRUE' \
      -keyout ca.key -out ca.pem 2>/dev/null
    issue_preparer_fixture_cert server 'DNS:reference-preparer.example.invalid' serverAuth
    issue_preparer_fixture_cert accepted "URI:$identity" clientAuth
    issue_preparer_fixture_cert wrong 'URI:spiffe://example.invalid/other-service' clientAuth
    cat server.pem server.key > serving.pem
  )

  local -a k=(kubectl --context "$KUBECTL_CONTEXT" -n ate-system)
  "${k[@]}" create secret generic reference-preparer-tls \
    --from-file="ca.pem=$SUBSTRATE_PREPARER_TLS_DIR/ca.pem" --from-file="serving.pem=$SUBSTRATE_PREPARER_TLS_DIR/serving.pem"
  # Keep the default Service and its endpoints untouched by selecting distinct
  # labels. Reuse the router's Pod identity for the Actor-facing connection.
  "${k[@]}" get deployment atenet-router -o json | jq --arg image "$repository@$digest" --arg identity "$identity" '
    {apiVersion, kind, metadata:{name:"reference-preparer-router",namespace:.metadata.namespace}, spec}
    | .spec.selector.matchLabels.app = "reference-preparer-router"
    | .spec.template.metadata.labels.app = "reference-preparer-router"
    | .spec.template.spec.volumes |= (map(select(.name != "servicedns")) + [{name:"fixture-ingress-tls",secret:{secretName:"reference-preparer-tls"}}])
    | .spec.template.spec.containers |= map(
        if .name == "atenet-router" then
          .image = $image
          | .args |= (map(select(startswith("--envoy-cert-path=") | not)) + [
              "--envoy-cert-path=/run/reference-ingress/serving.pem",
              "--ingress-client-ca-file=/run/reference-ingress/ca.pem",
              "--ingress-client-source=127.0.0.1",
              "--ingress-client-uri-san=" + $identity])
        elif .name == "envoy" then
          .volumeMounts |= (map(select(.name != "servicedns")) + [{name:"fixture-ingress-tls",mountPath:"/run/reference-ingress",readOnly:true}])
        else . end)
  ' | "${k[@]}" create -f -
  if ! "${k[@]}" rollout status deployment/reference-preparer-router --timeout=120s; then
    "${k[@]}" get events -o json | jq '[.items[] | select(.involvedObject.name | startswith("reference-preparer-router")) | {reason,message}]' \
      | tee "$receipt/preparer-router-events.json" >&2
    "${k[@]}" logs deployment/reference-preparer-router --all-containers --tail=70 >&2 || true
    return 1
  fi
  "${k[@]}" get pods -l app=reference-preparer-router -o json | jq -e \
    --arg image "$repository@$digest" --arg digest "$digest" --arg config "$(jq -er .configDigest "$layout/atenet.oci.json")" '
      [.items[] as $pod | $pod.status.containerStatuses[]? | select(.name == "atenet-router")
        | {ready,imageID,declared:($pod.spec.containers[]|select(.name=="atenet-router")|.image)}]
      | length == 1 and all(.[]; .ready and .declared==$image and
          (.imageID|sub("^containerd://";"")|endswith("@"+$digest) or . == $digest or . == $config))' >/dev/null
  printf '%s\n' "$repository@$digest" > "$receipt/preparer-router-image"

  "${k[@]}" port-forward --address 127.0.0.1 deployment/reference-preparer-router :8444 > "$receipt/preparer-router-forward.log" 2>&1 &
  preparer_forward_pid=$!
  for ((attempt=0; attempt<50; attempt++)); do
    SUBSTRATE_PREPARER_TLS_ADDRESS=$(sed -nE 's/^Forwarding from (127\.0\.0\.1:[0-9]+) -> 8444$/\1/p' "$receipt/preparer-router-forward.log")
    if [[ -n "$SUBSTRATE_PREPARER_TLS_ADDRESS" ]]; then
      export SUBSTRATE_PREPARER_TLS_ADDRESS
      return
    fi
    kill -0 "$preparer_forward_pid" || break
    sleep 0.2
  done
  cat "$receipt/preparer-router-forward.log" >&2
  return 1
}

issue_preparer_fixture_cert() {
  local name=$1 san=$2 usage=$3
  printf 'subjectAltName=%s\nextendedKeyUsage=%s\n' "$san" "$usage" > "$name.ext"
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
    -keyout "$name.key" -out "$name.csr" 2>/dev/null
  openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 \
    -extfile "$name.ext" -out "$name.pem" 2>/dev/null
}
