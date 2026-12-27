def row($mode; $state):
  map(select(.mode == $mode and .state == $state)) |
  "| \($mode) | \($state) | \(map(.firstRequestMs) | add) | \(map(.registryBytes) | add) | \(map(.sampledPeakBytes) | max) |";

group_by(.round, .state) as $pairs |
if length != 20 or ($pairs | length) != 10 or
   (map(.image) | unique | length) != 1 or (map(.layer) | unique | length) != 1 or
   (map(.round) | unique) != [1,2,3,4,5] or (map(.state) | unique) != ["cold","warm"] or
   any($pairs[]; (map(.mode) | sort) != ["demand","prepull"]) or
   any(.[]; .firstRequestMs <= 0 or .sampledPeakBytes <= 0 or
     (if .state == "cold" then .browserGets != 1 or .registryBytes <= 0 else .registryBytes != 0 end))
then error("Expected five paired cold and warm starts with exactly one Chromium transfer per fresh layout") else . end |
((map(select(.mode == "prepull").firstRequestMs) | add) < (map(select(.mode == "demand").firstRequestMs) | add) and
  all($pairs[] | select(.[0].state == "cold"); sort_by(.mode) |
    .[1].firstRequestMs < .[0].firstRequestMs and .[1].registryBytes <= .[0].registryBytes)) as $consistent |
"### First browser HTTP 200 on a loopback proxy",
"",
"Five starts per row include layer preparation. The sampled peak covers the temporary OCI store and unpacked browser.",
"",
"| Mode | Cache | Total ms | Registry GET bytes | Peak bytes |",
"| --- | --- | ---: | ---: | ---: |",
row("demand"; "cold"), row("prepull"; "cold"), row("demand"; "warm"), row("prepull"; "warm"), "",
if $consistent then "Prepull improved all five cold pairs without extra transfer. Confirm the result on the intended network before changing policy."
else "No consistent overall gain at equal or lower transfer. Keep the current strategy." end
