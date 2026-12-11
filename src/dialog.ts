// Windows標準の「開く」「名前を付けて保存」ダイアログ。値は環境変数で渡し、コマンド文字列には埋め込まない。
const script = (body: string) => `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = 'CenterScreen' }
$owner.Show(); $owner.Activate()
${body}
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.FileName) }
$owner.Close()
`;

async function show(body: string, env: Record<string, string>): Promise<string | null> {
  const encoded = Buffer.from(script(body), "utf16le").toString("base64");
  const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(`ダイアログを開けませんでした: ${err.slice(0, 200)}`);
  return out.trim() || null;
}

export const openDialog = () =>
  show(
    `$d = New-Object Windows.Forms.OpenFileDialog
$d.Filter = 'Premiere Pro プロジェクト (*.prproj)|*.prproj'`,
    {},
  );

export const saveDialog = (dir: string, name: string) =>
  show(
    `$d = New-Object Windows.Forms.SaveFileDialog
$d.Filter = 'SRT字幕 (*.srt)|*.srt'
$d.InitialDirectory = $env:PRS_DIR
$d.FileName = $env:PRS_NAME`,
    { PRS_DIR: dir, PRS_NAME: name },
  );
