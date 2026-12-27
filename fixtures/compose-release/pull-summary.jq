# Compare only identical cold workloads. A failed transfer still contributes to bytes and failure rate.
def row($mode):
  map(select(.mode == $mode)) |
  (map(select(.failed)) | length) as $failed |
  "| \($mode) | \(map(.elapsedMs) | add) | \(map(.bytes) | add) | \($failed)/5 (\($failed * 20)%) |";

group_by(.sharedLayer) as $pairs |
if ($pairs | length) != 5 or (map(.round) | unique) != [1,2,3,4,5] or
    any($pairs[]; (map(.mode) | sort) != ["parallel","serial"] or .[0].round != .[1].round)
then error("Expected five paired rounds with matching shared layers") else . end |
(all($pairs[]; (all(.[]; .cold and (.failed | not))) and
  (sort_by(.mode) | .[0].elapsedMs < .[1].elapsedMs and .[0].bytes <= .[1].bytes))) as $consistent |
"### Five paired cold pulls on a loopback registry",
"",
"| Strategy | Total ms | Registry GET bytes | Failed rounds |",
"| --- | ---: | ---: | ---: |",
row("serial"), row("parallel"), "",
if $consistent then "Parallel preparation was faster in every pair without extra transfer. Verify on the deployment network before opting in."
else "No consistent gain with equal or lower transfer and five successful cold pulls. Keep the existing pull strategy." end
