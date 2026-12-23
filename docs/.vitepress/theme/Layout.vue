<script setup lang="ts">
import { useData } from "vitepress";
import DefaultTheme from "vitepress/theme";

const { theme } = useData();
const version: string | undefined = theme.value.prerelease;
</script>

<template>
  <DefaultTheme.Layout>
    <template
      v-for="slot in ['doc-before', 'home-hero-before']"
      #[slot]
      :key="slot"
    >
      <div v-if="version" class="vp-doc prerelease">
        <div class="warning custom-block">
          <p class="custom-block-title">These pages describe {{ version }}</p>
          <p>
            A plain install gives the last stable version. For this one, use
            <code>npm install taglib-wasm@beta</code> or, in Deno,
            <code>npm:taglib-wasm@beta</code> or
            <code>jsr:@charlesw/taglib-wasm@^{{ version }}</code
            >.
          </p>
        </div>
      </div>
    </template>
  </DefaultTheme.Layout>
</template>

<style scoped>
.prerelease {
  max-width: 1152px;
  margin: 0 auto;
}
</style>
