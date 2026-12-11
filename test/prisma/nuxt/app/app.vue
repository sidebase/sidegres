<script setup lang="ts">
const { data: posts } = await useFetch('/api/posts')
</script>

<template>
  <main>
    <h1>Sidegres verification</h1>
    <ul>
      <li v-for="post in posts" :key="post.id">
        {{ post.title }}
      </li>
    </ul>
  </main>
</template>
