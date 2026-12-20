(() => {
  const file = document.getElementById('csv-file');
  const input = document.getElementById('csv-input');
  const status = document.getElementById('csv-file-status');
  const button = document.getElementById('csv-preview-button');
  const limit = 100 * 1024;
  let selection = 0;
  file.addEventListener('change', async () => {
    const request = ++selection;
    const chosen = file.files[0];
    input.value = '';
    status.textContent = '';
    button.disabled = false;
    if (!chosen) return;
    if (chosen.size > limit) {
      status.textContent = 'File exceeds 100 KB. Split it into smaller CSV files.';
      file.value = '';
      return;
    }
    button.disabled = true;
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await chosen.arrayBuffer());
      if (request !== selection) return;
      input.value = content;
      status.textContent = chosen.name + ' loaded. Click Preview Import.';
    } catch {
      if (request !== selection) return;
      status.textContent = 'Cannot read this file. Save as UTF-8 CSV and try again.';
    } finally {
      if (request === selection) button.disabled = false;
    }
  });
  document.getElementById('csv-form').addEventListener('submit', event => {
    if (new TextEncoder().encode(input.value).length > limit) {
      event.preventDefault();
      status.textContent = 'CSV exceeds 100 KB. Split it into smaller files.';
    }
  });
})();
