package antigravity

func (p *Adapter) ClaimRuntimeClose(token, id string) bool {
	p.mu.Lock()
	r := p.runtimes[token]
	p.mu.Unlock()
	if r == nil {
		return false
	}
	r.refreshMu.Lock()
	defer r.refreshMu.Unlock()
	// Hold a fresh snapshot's shared file lock through the claim. Busy, partial
	// or unreadable snapshots cannot authorize closing from cached identity.
	snapshot, _, unlock, err := readLockedAntigravitySnapshot(r.snapshotPath)
	if err != nil {
		return false
	}
	defer unlock()
	if snapshot.ConversationID != id {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.runtimes[token] != r || r.closing || !r.identitySeen || r.ambiguous || r.expectedID != id {
		return false
	}
	r.closing = true
	return true
}
