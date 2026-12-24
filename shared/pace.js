// Keeps this phone under the mailbox's speed limit, which cuts off anyone who sends too fast.

/** Every piece of a file, coming or going, takes a turn here. gap: the least time between two of them. */
export function createPace(gap = 110) {
  let next = 0;
  return async () => { const at = Math.max(Date.now(), next); next = at + gap; if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now())); };
}
/** Runs a few jobs at a time; the rest wait in line. first: go to the front, for something the person just tapped. */
export function createQueue(most) {
  const line = []; let going = 0;
  const step = () => { while (going < most && line.length) { going++; line.shift().start(); } };
  return {
    add(run, { id, first = false } = {}) {
      return new Promise((yes, no) => {
        const start = () => Promise.resolve().then(run).then(yes, no).finally(() => { going--; step(); });
        first ? line.unshift({ id, start }) : line.push({ id, start }); step();
      });
    },
    hurry(id) { const i = line.findIndex((x) => x.id === id); if (i > 0) line.unshift(...line.splice(i, 1)); },
  };
}
