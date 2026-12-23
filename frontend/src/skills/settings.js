// Transparent GitHub-fetched skill installer for the Settings dialog.
// Never fetches from the network automatically and never writes anything until
// the user explicitly fetches, reads the full text, and chooses a target Agent.

function safeHttpsURL(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function shortHash(hash) {
  const value = String(hash || '').trim();
  return value.length > 12 ? value.slice(0, 12) : value;
}

export function createSkillSettings({ backend, el, setStatus, writeClipboard }) {
  let generation = 0;
  const stop = () => { generation += 1; };

  async function mount(panel) {
    stop();
    const current = generation;
    const live = () => current === generation;

    let state = null;
    let ready = false;
    let busy = false;
    let stateVersion = 0;
    let confirmUninstallProvider = '';

    panel.appendChild(el('h3', 'settings-section-title', '主会话审核 Skill'));
    panel.appendChild(el(
      'p',
      'settings-section-description',
      'Antigravity、Claude Code 与 Codex（含新建和恢复的旧会话）均使用同一份公开的 theone-review Skill，在主会话内通过 TheOne 本地管道唤起预填审核确认框。TheOne 本体不内嵌该文本，也不会私自修改你的配置；请先从 GitHub 拉取并阅读完整原文，再按需安装。',
    ));

    const sourceBar = el('div', 'skill-source-bar');
    const sourceLink = el('a', 'update-release-link skill-source-link', '在 GitHub 查看源文件');
    sourceLink.setAttribute('target', '_blank');
    sourceLink.setAttribute('rel', 'noopener noreferrer');
    sourceLink.hidden = true;

    const actions = el('div', 'skill-actions');
    const fetchButton = el('button', 'update-action', '从 GitHub 拉取并查看');
    fetchButton.type = 'button';
    fetchButton.dataset.skillAction = 'fetch';
    const copyButton = el('button', 'update-action', '复制原文');
    copyButton.type = 'button';
    copyButton.dataset.skillAction = 'copy';
    copyButton.hidden = true;
    actions.append(fetchButton, copyButton);
    sourceBar.append(actions, sourceLink);
    panel.appendChild(sourceBar);

    const feedback = el('p', 'settings-note skill-feedback', '正在读取本机安装状态…');
    feedback.dataset.skillField = 'feedback';
    feedback.setAttribute('role', 'status');
    panel.appendChild(feedback);

    const previewBox = el('div', 'skill-preview');
    const previewHeader = el('div', 'skill-preview-header');
    const previewTitle = el('span', 'skill-preview-title', 'Skill 原文预览');
    const previewHash = el('code', 'skill-preview-hash', '');
    previewHeader.append(previewTitle, previewHash);
    const previewCode = el('pre', 'skill-preview-code', '尚未从 GitHub 拉取内容。点击上方「从 GitHub 拉取并查看」后，将在此完整展示 SKILL.md 原文，核对无误后即可安装。');
    previewCode.dataset.skillField = 'preview';
    previewBox.append(previewHeader, previewCode);
    panel.appendChild(previewBox);

    panel.appendChild(el('h3', 'settings-section-title', '本机 Agent 全局目录'));
    const targetsList = el('div', 'skill-targets');
    targetsList.dataset.skillField = 'targets';
    panel.appendChild(targetsList);

    const setFeedback = (text, tone = '') => {
      feedback.textContent = text;
      feedback.className = 'settings-note skill-feedback' + (tone ? ' is-' + tone : '');
    };

    const render = () => {
      const hasFetch = typeof backend?.FetchReviewSkillFromGitHub === 'function';
      const hasInstall = typeof backend?.InstallReviewSkill === 'function';
      const hasUninstall = typeof backend?.UninstallReviewSkill === 'function';
      const fetched = Boolean(state?.remoteFetched && state?.remoteContent && state?.remoteSha256);

      fetchButton.disabled = !ready || busy || !hasFetch;
      fetchButton.textContent = fetched ? '重新拉取' : '从 GitHub 拉取并查看';
      copyButton.hidden = !fetched || typeof writeClipboard !== 'function';
      copyButton.disabled = busy || !fetched;

      const href = safeHttpsURL(state?.sourceUrl);
      if (href) {
        sourceLink.setAttribute('href', href);
        sourceLink.title = href;
        sourceLink.hidden = false;
      } else {
        sourceLink.hidden = true;
      }

      if (fetched) {
        previewHash.textContent = 'SHA-256: ' + shortHash(state.remoteSha256);
        previewHash.title = state.remoteSha256;
        previewCode.textContent = state.remoteContent;
        previewCode.classList.remove('is-empty');
      } else {
        previewHash.textContent = '';
        previewHash.title = '';
        previewCode.textContent = '尚未从 GitHub 拉取内容。点击上方「从 GitHub 拉取并查看」后，将在此完整展示 SKILL.md 原文，核对无误后即可安装。';
        previewCode.classList.add('is-empty');
      }

      targetsList.innerHTML = '';
      const targets = Array.isArray(state?.targets) ? state.targets : [];
      if (targets.length === 0) {
        targetsList.appendChild(el('p', 'settings-note', ready ? '未检测到可配置的 Agent 目录。' : '正在检查本机 Agent 目录…'));
        return;
      }

      for (const target of targets) {
        const card = el('div', 'skill-target-card');
        card.dataset.provider = target.provider;

        const row = el('div', 'skill-target-row');
        row.dataset.provider = target.provider;

        const meta = el('div', 'skill-target-meta');
        const head = el('div', 'skill-target-head');
        head.appendChild(el('span', 'skill-target-name', target.name || target.provider));

        const conflicted = Boolean(target.conflict || target.error);
        const canUninstall = Boolean(target.installed && !conflicted && target.sha256);
        if (confirmUninstallProvider === target.provider && !canUninstall) {
          confirmUninstallProvider = '';
        }
        let badgeText = '未安装';
        let badgeClass = 'skill-badge';
        if (conflicted) {
          badgeText = target.conflict ? '冲突' : '异常';
          badgeClass += ' is-error';
        } else if (target.installed) {
          if (fetched) {
            badgeText = target.matchesRemote ? '已是最新' : '有更新';
            badgeClass += target.matchesRemote ? ' is-ok' : ' is-warn';
          } else {
            badgeText = '已安装';
            badgeClass += ' is-ok';
          }
        }
        const badge = el('span', badgeClass, badgeText);
        badge.dataset.skillStatus = target.provider;
        head.appendChild(badge);

        const pathNode = el('div', 'skill-target-path', target.path || '');
        pathNode.title = target.path || '';
        meta.append(head, pathNode);
        if (target.error) {
          meta.appendChild(el('div', 'skill-target-error', target.error));
        }

        const controls = el('div', 'skill-target-actions');
        const installBtn = el(
          'button',
          'update-action skill-target-button',
          target.installed ? (fetched && target.matchesRemote ? '已是最新' : '覆盖更新') : '安装',
        );
        installBtn.type = 'button';
        installBtn.dataset.skillInstall = target.provider;
        const upToDate = Boolean(target.installed && fetched && target.matchesRemote && !conflicted);
        installBtn.disabled = !ready || busy || !hasInstall || !fetched || conflicted || upToDate;
        installBtn.title = conflicted
          ? '目标位置存在冲突或异常文件，为防止误覆盖请手动检查处理'
          : (!fetched
            ? '请先从 GitHub 拉取并核对完整原文后再安装'
            : (upToDate ? '本机文件与已拉取的 GitHub 内容一致' : '将上方已核对的原文写入该 Agent 全局目录'));
        installBtn.addEventListener('click', () => { void handleInstall(target); });
        controls.appendChild(installBtn);

        if (canUninstall) {
          const uninstallBtn = el('button', 'update-action skill-target-button skill-target-uninstall', '卸载');
          uninstallBtn.type = 'button';
          uninstallBtn.dataset.skillUninstall = target.provider;
          uninstallBtn.disabled = !ready || busy || !hasUninstall;
          uninstallBtn.title = '卸载前将显示完整路径并需再次确认';
          uninstallBtn.addEventListener('click', () => {
            if (!ready || busy) return;
            confirmUninstallProvider = confirmUninstallProvider === target.provider ? '' : target.provider;
            render();
          });
          controls.appendChild(uninstallBtn);
        }

        row.append(meta, controls);
        card.appendChild(row);

        if (confirmUninstallProvider === target.provider && canUninstall) {
          const confirmBox = el('div', 'skill-confirm-box');
          confirmBox.dataset.skillConfirm = target.provider;
          confirmBox.setAttribute('role', 'alert');
          const confirmText = el(
            'p',
            'skill-confirm-text',
            `确认删除「${target.path || ''}」？同名自建文件及个人修改也会被删除；仅删除该文件，目录内其他文件保留，目录为空时一并移除。`,
          );
          const confirmActions = el('div', 'skill-confirm-actions');
          const confirmBtn = el('button', 'update-action skill-target-button skill-confirm-danger', '确认卸载');
          confirmBtn.type = 'button';
          confirmBtn.dataset.skillUninstallConfirm = target.provider;
          confirmBtn.disabled = busy || !hasUninstall;
          confirmBtn.addEventListener('click', () => { void handleUninstall(target); });
          const cancelBtn = el('button', 'update-action skill-target-button', '取消');
          cancelBtn.type = 'button';
          cancelBtn.dataset.skillUninstallCancel = target.provider;
          cancelBtn.disabled = busy;
          cancelBtn.addEventListener('click', () => {
            confirmUninstallProvider = '';
            render();
          });
          confirmActions.append(confirmBtn, cancelBtn);
          confirmBox.append(confirmText, confirmActions);
          card.appendChild(confirmBox);
        }

        targetsList.appendChild(card);
      }
    };

    async function refreshState() {
      if (typeof backend?.GetReviewSkillState !== 'function') return;
      const version = ++stateVersion;
      try {
        const fresh = await backend.GetReviewSkillState();
        if (!live() || stateVersion !== version) return;
        state = fresh;
      } catch {
        // Keep current state if follow-up refresh fails.
      }
    }

    async function handleFetch() {
      if (!ready || busy || !live() || typeof backend?.FetchReviewSkillFromGitHub !== 'function') return;
      confirmUninstallProvider = '';
      busy = true;
      const version = ++stateVersion;
      setFeedback('正在从 GitHub 拉取 SKILL.md 原文…');
      render();
      try {
        const next = await backend.FetchReviewSkillFromGitHub();
        if (!live() || stateVersion !== version) return;
        state = next;
        setFeedback('已从 GitHub 拉取最新原文。请先阅读下方内容，确认无误后再选择要安装的 Agent。', 'ok');
      } catch (error) {
        if (!live() || stateVersion !== version) return;
        const msg = '拉取失败：' + String(error?.message || error).replace(/^Error:\s*/, '');
        setFeedback(msg, 'error');
        setStatus?.(msg, 'warn');
      } finally {
        busy = false;
        if (live()) render();
      }
    }

    async function handleCopy() {
      if (busy || !live() || !state?.remoteContent || typeof writeClipboard !== 'function') return;
      try {
        await writeClipboard(state.remoteContent);
        if (!live()) return;
        setFeedback('已复制 Skill 原文到剪贴板，也可手动放进单个项目的 .agents/skills/theone-review/SKILL.md。', 'ok');
      } catch (error) {
        if (!live()) return;
        setFeedback('复制失败：' + String(error?.message || error).replace(/^Error:\s*/, ''), 'error');
      }
    }

    async function handleInstall(target) {
      if (!ready || busy || !live() || !state?.remoteSha256 || typeof backend?.InstallReviewSkill !== 'function') return;
      if (target.conflict || target.error) return;
      confirmUninstallProvider = '';
      busy = true;
      const version = ++stateVersion;
      const expectedLocalHash = target.installed ? (target.sha256 || '') : '';
      setFeedback(`正在写入 ${target.name || target.provider} 全局 Skill…`);
      render();
      try {
        const next = await backend.InstallReviewSkill(target.provider, state.remoteSha256, expectedLocalHash);
        if (!live() || stateVersion !== version) return;
        state = next;
        const msg = `已为 ${target.name || target.provider} 安装 theone-review Skill（新开或重开的会话生效）。`;
        setFeedback(msg, 'ok');
        setStatus?.(msg, 'ok');
      } catch (error) {
        if (!live()) return;
        const msg = '安装失败：' + String(error?.message || error).replace(/^Error:\s*/, '');
        setFeedback(msg, 'error');
        setStatus?.(msg, 'warn');
        await refreshState();
      } finally {
        busy = false;
        if (live()) render();
      }
    }

    async function handleUninstall(target) {
      if (!ready || busy || !live() || !target?.sha256 || typeof backend?.UninstallReviewSkill !== 'function') return;
      if (target.conflict || target.error) return;
      confirmUninstallProvider = '';
      busy = true;
      const version = ++stateVersion;
      setFeedback(`正在卸载 ${target.name || target.provider} 的 theone-review Skill…`);
      render();
      try {
        const next = await backend.UninstallReviewSkill(target.provider, target.sha256);
        if (!live() || stateVersion !== version) return;
        state = next;
        const msg = `已卸载 ${target.name || target.provider} 的 theone-review Skill。`;
        setFeedback(msg, 'ok');
        setStatus?.(msg, 'ok');
      } catch (error) {
        if (!live()) return;
        const msg = '卸载失败：' + String(error?.message || error).replace(/^Error:\s*/, '');
        setFeedback(msg, 'error');
        setStatus?.(msg, 'warn');
        await refreshState();
      } finally {
        busy = false;
        if (live()) render();
      }
    }

    fetchButton.addEventListener('click', () => { void handleFetch(); });
    copyButton.addEventListener('click', () => { void handleCopy(); });
    render();

    if (typeof backend?.GetReviewSkillState !== 'function') {
      ready = true;
      setFeedback('当前程序未提供 Skill 状态接口。', 'warn');
      render();
      return;
    }

    const initialVersion = ++stateVersion;
    try {
      const loaded = await backend.GetReviewSkillState();
      if (!live() || stateVersion !== initialVersion) return;
      state = loaded;
      ready = true;
      setFeedback(
        loaded?.remoteFetched
          ? '已加载此前拉取的 GitHub 原文与本机状态，可核对后安装或重新拉取。'
          : '仅检查了本机目录，未自动联网。点击「从 GitHub 拉取并查看」审阅完整原文后再决定是否安装。',
      );
      render();
    } catch (error) {
      if (!live() || stateVersion !== initialVersion) return;
      ready = true;
      setFeedback('无法读取本机 Skill 状态：' + String(error?.message || error).replace(/^Error:\s*/, ''), 'error');
      render();
    }
  }

  return { mount, stop };
}
