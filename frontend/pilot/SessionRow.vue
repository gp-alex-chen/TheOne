<script setup>
defineProps({row: Object, session: Object, identity: String});
</script>

<template>
  <div class="session-item" :class="{
         'fold-hidden': row.folded, 'review-session': session.reviewParentId, 'review-context': session.reviewContext,
       }"
       :role="session.reviewContext ? null : 'button'" :draggable="row.draggable"
       :data-id="session.id" :data-dir="identity" :data-raw-dir="session.dir || ''"
       :data-name="session.name || ''" :data-time="session.time || ''"
       :data-provider="row.provider" :data-provider-name="row.providerName"
       :data-temporary="!!session.temporary" :data-exited-temporary="!!session.exitedTemporary"
       :data-deletion-pending="!!session.deletionPending" :data-review-parent-id="session.reviewParentId"
       :data-review-id="session.reviewParentId ? session.reviewId : null">
    <div class="s-name">
      <span class="badge idle" :data-id="session.id" :data-provider="row.provider"
            :data-temporary="!!session.temporary" />
      <span class="s-name-text">{{ session.name }}</span>
      <span class="s-indicator" aria-hidden="true" />
      <span class="s-actions">
        <button type="button" class="s-more" :hidden="!row.canOpenMenu"
                :aria-label="'更多操作 ' + session.name" title="更多操作（审核 / 重命名 / 归档）">⋯</button>
        <button type="button" class="s-close" :aria-label="'关闭会话 ' + session.name" title="关闭此终端连接">×</button>
      </span>
    </div>
  </div>
</template>
