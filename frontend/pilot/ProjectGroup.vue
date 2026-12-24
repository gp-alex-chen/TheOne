<script setup>
import { folderIcon, plusIcon } from '../src/sessions/sidebar-icons.js';
import SessionRow from './SessionRow.vue';

const props = defineProps({group: Object});

function keydown(event) {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    props.group.menu(rect.left + 20, rect.bottom + 2);
  } else if (['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    props.group.toggle(event.currentTarget);
  }
}
</script>

<template>
  <div class="group" :class="{collapsed: group.collapsed}" :style="{top: group.top}">
    <div class="group-head" role="button" tabindex="0" :data-dir="group.identity"
         :data-collapse-locked="group.forceExpanded" :data-favorite="group.favorite"
         :aria-expanded="!group.collapsed" @keydown.self="keydown"
         @click="group.toggle($event.currentTarget)"
         @contextmenu.prevent="group.menu($event.clientX, $event.clientY)">
      <span class="folder-icon" :class="{favorite: group.favorite}" aria-hidden="true"
            :title="group.folderTitle" v-html="folderIcon" />
      <span class="group-name" :title="group.startDir">{{ group.label }}</span>
      <span class="group-count" />
      <span class="group-usage" :hidden="!group.usage" :title="group.usageTitle">{{ group.usage }}</span>
      <button class="plus" type="button" aria-haspopup="menu" aria-expanded="false"
              :title="'在 ' + group.startDir + ' 新建会话'" :aria-label="'在「' + (group.label || '项目') + '」中新建会话'"
              @click.stop="group.start($event)" v-html="plusIcon" />
    </div>
    <div class="group-body" :style="{paddingTop: group.inset}">
      <SessionRow v-for="row in group.sessions" :key="row.session.id" :row="row"
                  :session="row.session" :identity="group.identity" />
    </div>
    <div class="group-attention" />
  </div>
</template>
