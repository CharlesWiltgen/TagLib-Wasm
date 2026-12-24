import { defineConfig } from "vitepress";
import { version } from "../../package.json";

export default defineConfig({
  lang: "en-US",
  title: "TagLib-Wasm",
  description:
    "TagLib compiled to WebAssembly with TypeScript bindings for universal audio metadata handling",

  base: "/TagLib-Wasm/",

  lastUpdated: true,

  // Dead links checking enabled
  ignoreDeadLinks: false,

  // Clean URLs (no .html extension)
  cleanUrls: true,

  themeConfig: {
    // Shows the notice in theme/Layout.vue; a stable version shows none.
    prerelease: version.includes("-") ? version : undefined,
    logo: undefined,
    siteTitle: "TagLib-Wasm",

    search: {
      provider: "local",
    },

    editLink: {
      pattern:
        "https://github.com/CharlesWiltgen/TagLib-Wasm/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },

    socialLinks: [
      { icon: "github", link: "https://github.com/CharlesWiltgen/TagLib-Wasm" },
      { icon: "npm", link: "https://www.npmjs.com/package/taglib-wasm" },
    ],

    nav: [
      { text: "Guide", link: "/guide/" },
      { text: "API Reference", link: "/api/" },
      { text: "Examples", link: "/guide/examples" },
      { text: "NPM", link: "https://www.npmjs.com/package/taglib-wasm" },
    ],

    sidebar: {
      "/guide/": [
        {
          text: "Getting Started",
          items: [
            { text: "Introduction", link: "/guide/" },
            { text: "Installation", link: "/guide/installation" },
            { text: "Quick Start", link: "/guide/quick-start" },
            { text: "Gotchas", link: "/guide/gotchas" },
            { text: "Migrating to 3.0", link: "/guide/migrating-to-3" },
            { text: "Platform Guide", link: "/guide/platform-examples" },
            { text: "Deno Compile", link: "/guide/deno-compile" },
          ],
        },
        {
          text: "Features",
          items: [
            { text: "Cover Art", link: "/guide/cover-art" },
            { text: "Track Ratings", link: "/guide/ratings" },
            { text: "Chapters", link: "/guide/chapters" },
            {
              text: "Synchronized Lyrics & Timing",
              link: "/guide/synchronized-frames",
            },
            {
              text: "Broadcast Metadata (BWF)",
              link: "/guide/broadcast-metadata",
            },
            { text: "Folder Operations", link: "/guide/folder-operations" },
            { text: "Examples", link: "/guide/examples" },
            { text: "Codec Detection", link: "/guide/codec-detection" },
            { text: "Album Processing", link: "/guide/album-processing" },
            {
              text: "Performance & Streaming",
              link: "/guide/performance-streaming",
            },
          ],
        },
        {
          text: "Core Concepts",
          items: [
            {
              text: "Runtime Compatibility",
              link: "/concepts/runtime-compatibility",
            },
            { text: "Memory Management", link: "/concepts/memory-management" },
            { text: "Performance", link: "/concepts/performance" },
            { text: "Error Handling", link: "/concepts/error-handling" },
            {
              text: "Files with Multiple Tags",
              link: "/concepts/files-with-multiple-tags",
            },
            {
              text: "Differences from TagLib",
              link: "/concepts/differences-from-taglib",
            },
          ],
        },
        {
          text: "API Reference",
          items: [
            { text: "Overview", link: "/api/" },
            { text: "Folder API", link: "/api/folder-api" },
            { text: "Tag Name Constants", link: "/api/tag-constants" },
            { text: "Property Map", link: "/api/property-map" },
          ],
        },
        {
          text: "Advanced",
          items: [
            { text: "Implementation", link: "/advanced/implementation" },
            { text: "Troubleshooting", link: "/advanced/troubleshooting" },
            {
              text: "Cloudflare Workers",
              link: "/advanced/cloudflare-workers",
            },
          ],
        },
      ],
      "/api/": [
        {
          text: "API Reference",
          items: [
            { text: "Overview", link: "/api/" },
            { text: "Folder API", link: "/api/folder-api" },
            { text: "Tag Name Constants", link: "/api/tag-constants" },
            { text: "Property Map", link: "/api/property-map" },
          ],
        },
      ],
      "/concepts/": [
        {
          text: "Core Concepts",
          items: [
            {
              text: "Runtime Compatibility",
              link: "/concepts/runtime-compatibility",
            },
            { text: "Memory Management", link: "/concepts/memory-management" },
            { text: "Performance", link: "/concepts/performance" },
            { text: "Error Handling", link: "/concepts/error-handling" },
            {
              text: "Files with Multiple Tags",
              link: "/concepts/files-with-multiple-tags",
            },
            {
              text: "Differences from TagLib",
              link: "/concepts/differences-from-taglib",
            },
          ],
        },
      ],
      "/advanced/": [
        {
          text: "Advanced Topics",
          items: [
            { text: "Implementation", link: "/advanced/implementation" },
            { text: "Troubleshooting", link: "/advanced/troubleshooting" },
            {
              text: "Cloudflare Workers",
              link: "/advanced/cloudflare-workers",
            },
          ],
        },
      ],
    },

    footer: {
      message: "Released under the MIT License.",
      copyright: "Copyright © 2024-present Charles Wiltgen",
    },
  },
});
