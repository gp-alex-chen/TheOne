<script setup>
import ProjectGroup from './ProjectGroup.vue';

defineProps({groups: Array});
</script>

<template>
  <ProjectGroup v-for="group in groups" :key="group.identity" :group="group" />
</template>
