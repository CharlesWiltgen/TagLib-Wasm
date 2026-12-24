---
search: false
head:
  - [meta, { name: robots, content: noindex }]
---

<script setup>
import { onMounted } from "vue";
import { withBase } from "vitepress";
onMounted(() =>
  location.replace(
    withBase("/concepts/differences-from-taglib.html") + location.hash,
  ),
);
</script>

# This page has moved

It's now called [Differences from TagLib](./differences-from-taglib.md).
