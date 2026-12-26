// 复制安装命令：注释行不复制；失败时按钮上说明，不弹提示
const button = document.querySelector(".copy");
if (button) {
  const label = button.textContent;
  button.hidden = false;
  button.addEventListener("click", async () => {
    const text = document
      .querySelector(".code code")
      .textContent.split("\n")
      .map((line) => line.replace(/\s*#.*$/, ""))
      .filter(Boolean)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = button.dataset.done;
    } catch {
      button.textContent = button.dataset.failed;
    }
    setTimeout(() => (button.textContent = label), 1600);
  });
}
