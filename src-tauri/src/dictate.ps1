$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
    Where-Object { $_.Culture.Name -like 'zh-*' } | Select-Object -First 1
if (!$recognizer) { exit 2 }
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer)
try {
    $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    try { $engine.SetInputToDefaultAudioDevice() } catch { exit 3 }
    $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(10)
    Register-ObjectEvent -InputObject $engine -EventName RecognizeCompleted -SourceIdentifier Done | Out-Null
    $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Single)
    $last = -1
    while (!($done = Get-Event -SourceIdentifier Done -ErrorAction SilentlyContinue)) {
        $level = [Math]::Round($engine.AudioLevel / 5) * 5
        # The last voiced sample marks the end of speech even at a steady level.
        if ($level -ge 10 -or $level -ne $last) {
            [Console]::WriteLine("level:" + $level)
            $last = $level
        }
        Start-Sleep -Milliseconds 100
    }
    if ($done.SourceEventArgs.Error) { throw $done.SourceEventArgs.Error }
    $result = $done.SourceEventArgs.Result
    if ($result) { [Console]::WriteLine("text:" + $result.Text) }
} finally {
    $engine.Dispose()
}
