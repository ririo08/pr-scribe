; scripts/build.ts から ISCC /DVersion=x.y.z で呼ばれる
[Setup]
AppId={{6E0B4C0B-2B0C-4F0E-9E0B-5D7F1C9A3B21}
AppName=pr-scribe
AppVersion={#Version}
AppPublisher=ririo08
AppPublisherURL=https://github.com/ririo08/pr-scribe
VersionInfoVersion={#Version}
DefaultDirName={autopf}\pr-scribe
DefaultGroupName=pr-scribe
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
AppMutex=pr-scribe
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\pr-scribe.exe
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
OutputDir=..\dist
OutputBaseFilename=pr-scribe-{#Version}-setup

[Languages]
Name: "ja"; MessagesFile: "compiler:Languages\Japanese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[InstallDelete]
; 前のバージョンの同梱物を残さない
Type: filesandordirs; Name: "{app}\lib"
Type: filesandordirs; Name: "{app}\licenses"

[Files]
Source: "..\dist\pr-scribe\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{autoprograms}\pr-scribe"; Filename: "{app}\pr-scribe.exe"
Name: "{autodesktop}\pr-scribe"; Filename: "{app}\pr-scribe.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\pr-scribe.exe"; Description: "{cm:LaunchProgram,pr-scribe}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Data: String;
begin
  Data := ExpandConstant('{%USERPROFILE}\.cache\pr-scribe');
  if (Step = usPostUninstall) and (not UninstallSilent) and DirExists(Data) then
    if MsgBox('ダウンロードした音声認識モデルと設定も削除しますか？' + #13#10#13#10 + Data,
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      DelTree(Data, True, True, True);
end;
