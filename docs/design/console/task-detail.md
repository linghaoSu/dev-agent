<script setup>
import previewUrl from './task-preview-evidence.html?url'
</script>

# Task detail

<a :href="previewUrl" download="task-preview-evidence.html">Download the desktop preview and recovery prototype</a> from the Dev Agent Open Design project. Open the file locally and select a queue entry. Selecting a failed step expands and focuses it. Rechecking preserves the published commit and previous result. A partial receipt leaves the comparison unknown, and a queued review shows why it is waiting. The prototype uses synthetic records and makes no network requests.

The [Open Design keyframe](./task-detail.jpg) uses synthetic data. The console fits actions into the title row to keep short terminal panels usable. The tab rail follows the title and a compact line containing Agent, model and credential source.

The toolbar opens the exact review or comparison for the selected run. The Provenance tab displays the task's saved prompt composition in order. Allow space between each expanded heading and its retained text, and leave source and hash visible for blocks without text.
