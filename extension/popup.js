fetch("http://127.0.0.1:8787/health")
  .then((r) => r.json())
  .then((j) => {
    const el = document.getElementById("st");
    if (j.ok && j.chromeExtensionConnected) {
      el.innerHTML = '<span class="ok">● 연결됨</span> (로컬 브릿지 활성)';
    } else if (j.ok) {
      el.innerHTML = '<span class="ok">● 로컬 서버 활성</span> (폴링 동기화 중)';
    } else {
      el.innerHTML = '<span class="err">● 연결 안 됨</span>';
    }
  })
  .catch(() => {
    document.getElementById("st").innerHTML = '<span class="err">● 로컬 브릿지 꺼짐</span> (127.0.0.1:8787)';
  });
