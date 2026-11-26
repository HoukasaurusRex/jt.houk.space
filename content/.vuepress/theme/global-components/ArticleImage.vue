<template>
  <picture class="article-image-picture">
    <source
      v-if="webpSrcset"
      :srcset="webpSrcset"
      :sizes="sizes"
      type="image/webp"
    />
    <img
      v-bind="$attrs"
      :src="image?.src ?? src"
      :srcset="fallbackSrcset"
      :sizes="sizes"
      :width="image?.width"
      :height="image?.height"
      :alt="alt ?? image?.alt ?? fallbackAlt ?? ''"
      :loading="eager || priority ? 'eager' : 'lazy'"
      :fetchpriority="priority ? 'high' : undefined"
      decoding="async"
    />
  </picture>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import articleImages from '../../../../src/generated/article-images.json'

interface ResponsiveVariant {
  src: string
  width: number
  height: number
}

interface ArticleImageEntry {
  src: string
  width: number
  height: number
  webp: ResponsiveVariant[]
  fallback: ResponsiveVariant[]
  social: {
    src: string
    width: number
    height: number
    type: string
  }
  alt: string
}

interface Props {
  src: string
  alt?: string
  fallbackAlt?: string
  sizes?: string
  eager?: boolean
  priority?: boolean
}

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<Props>(), {
  eager: false,
  priority: false,
})

const image = computed(() =>
  (articleImages as { images: Record<string, ArticleImageEntry> }).images[props.src],
)

function makeSrcset(variants: ResponsiveVariant[] | undefined): string | undefined {
  if (!variants?.length) return undefined
  return variants.map(({ src, width }) => `${src} ${width}w`).join(', ')
}

const webpSrcset = computed(() => makeSrcset(image.value?.webp))
const fallbackSrcset = computed(() => makeSrcset(image.value?.fallback))
</script>

<style scoped>
.article-image-picture {
  display: block;
  width: 100%;
  height: 100%;
}
</style>
