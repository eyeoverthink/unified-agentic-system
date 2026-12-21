// Devin Plan View Component (`mountPlanView`) for structured execution plans & checklists.
export function mountPlanView(container, { plan = null, todos = [] } = {}) {
  const steps = plan?.steps || [];
  container.innerHTML = `
    <div class="card">
      <h3>Plan View ${plan?.mode ? `<span class="badge">${plan.mode}</span>` : ''}</h3>
      <div style="font-size:12px;color:var(--color-muted);margin-bottom:8px">${plan?.title || 'Execution Plan & Todo Checklist'}</div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${steps.map((s, i) => `
          <div class="event-item"><strong>Step ${i + 1}:</strong> ${typeof s === 'string' ? s : (s.title || s.description || JSON.stringify(s))}</div>
        `).join('') || '<div class="event-item">No active plan steps. Agents populate this via write_plan / todo_write.</div>'}
        ${todos.map((t) => `
          <div class="event-item">[${t.status === 'done' ? 'x' : ' '}] ${t.content}</div>
        `).join('')}
      </div>
    </div>
  `;
  return container;
}
