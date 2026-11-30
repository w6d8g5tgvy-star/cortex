'use strict';
// Smoke test the agents can see: each module loads. Real grading uses hidden tests the agents never see.
for (const m of ['slugify', 'duration', 'lru', 'csv']) require('./src/' + m);
console.log('modules load');
