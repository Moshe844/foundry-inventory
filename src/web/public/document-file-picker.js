(function () {
  'use strict';
  const documentTypes = {
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
    'application/vnd.ms-excel': ['.xls', '.xlsm'],
    'text/csv': ['.csv'], 'text/tab-separated-values': ['.tsv'],
    'application/pdf': ['.pdf'], 'application/json': ['.json'],
    'text/plain': ['.txt'], 'application/vnd.oasis.opendocument.spreadsheet': ['.ods']
  };
  document.querySelectorAll('[data-browse-document]').forEach(button => {
    const form = button.form, input = form?.querySelector('[data-device-file-picker]');
    const fallback = form?.querySelector('[data-document-fallback]');
    const status = form?.querySelector('[data-document-picker-status]');
    if (!input || !fallback || !status) return;
    // Imports hides the native input behind this button: name what was chosen
    // there too, and ask for a missing file in words rather than a browser bubble.
    if (typeof input.addEventListener === 'function') {
      input.addEventListener('change', () => { const file = input.files && input.files[0]; if (file) status.textContent = file.name + ' selected. Choose Read the file to preview it.'; });
      input.addEventListener('invalid', (event) => { event.preventDefault(); status.textContent = 'Choose a file first.'; if (typeof button.focus === 'function') button.focus(); });
    }
    let useFallback = typeof window.showOpenFilePicker !== 'function';
    function attach(file) {
      if (!file) return;
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      status.textContent = file.name + ' selected. Choose Read the file to preview it.';
      input.dispatchEvent(new Event('change', {bubbles: true}));
    }
    fallback.addEventListener('change', () => {
      try { attach(fallback.files?.[0]); }
      catch (_) { status.textContent = 'This browser could not attach the document. Use Choose file above.'; }
      // Allow selecting the same document again without changing the original file input.
      fallback.value = '';
    });
    button.addEventListener('click', async () => {
      if (useFallback) { fallback.click(); return; }
      button.disabled = true;
      try {
        // Invoke directly from the click: no preceding asynchronous work that
        // would lose Chrome's required user gesture. Request one read-only file,
        // not a directory or persistent read/write access.
        const [handle] = await window.showOpenFilePicker({
          multiple: false, startIn: 'downloads', id: 'stockchief-import',
          excludeAcceptAllOption: false,
          types: [{description: 'Spreadsheets and documents', accept: documentTypes}]
        });
        if (handle) attach(await handle.getFile());
      } catch (error) {
        if (error.name === 'AbortError') return;
        if (error.name === 'NotSupportedError') {
          useFallback = true;
          status.textContent = 'Click Browse files again to use the system document selector.';
        } else {
          status.textContent = 'Chrome could not open the document picker. Use Choose file above, or check Chrome file permissions.';
        }
      } finally { button.disabled = false; }
    });
  });
}());
