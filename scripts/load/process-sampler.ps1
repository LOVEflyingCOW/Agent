param(
  [string]$ProcessIds = "",
  [string]$RootProcessIds = "",
  [int]$IntervalMs = 500,
  [int]$DiscoveryIntervalMs = 1000
)

$ErrorActionPreference = "SilentlyContinue"
$explicitIds = @(
  $ProcessIds -split "," |
    Where-Object { $_ -match "^\d+$" } |
    ForEach-Object { [int]$_ }
)
$rootIds = @(
  $RootProcessIds -split "," |
    Where-Object { $_ -match "^\d+$" } |
    ForEach-Object { [int]$_ }
)
$rootIds = @($rootIds + $explicitIds | Select-Object -Unique)
$interval = [Math]::Max(100, $IntervalMs)
$discoveryInterval = [Math]::Max($interval, $DiscoveryIntervalMs)
$trackedIds = @($rootIds)
$parentByPid = @{}
$lastDiscoveryAt = 0

while ($true) {
  $sampledAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($rootIds.Count -gt 0 -and ($sampledAt - $lastDiscoveryAt) -ge $discoveryInterval) {
    $lastDiscoveryAt = $sampledAt
    $allProcesses = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId)
    $childrenByParent = @{}
    foreach ($candidate in $allProcesses) {
      $parentKey = [int]$candidate.ParentProcessId
      if (-not $childrenByParent.ContainsKey($parentKey)) {
        $childrenByParent[$parentKey] = [System.Collections.Generic.List[int]]::new()
      }
      $childrenByParent[$parentKey].Add([int]$candidate.ProcessId)
    }
    $discovered = [System.Collections.Generic.HashSet[int]]::new()
    $queue = [System.Collections.Generic.Queue[int]]::new()
    foreach ($processId in $rootIds) {
      if ($discovered.Add($processId)) {
        $queue.Enqueue($processId)
      }
    }
    while ($queue.Count -gt 0) {
      $parentId = $queue.Dequeue()
      if (-not $childrenByParent.ContainsKey($parentId)) {
        continue
      }
      foreach ($childId in $childrenByParent[$parentId]) {
        if ($discovered.Add($childId)) {
          $queue.Enqueue($childId)
        }
      }
    }
    $trackedIds = @($discovered)
    $parentByPid.Clear()
    foreach ($candidate in $allProcesses) {
      $parentByPid[[int]$candidate.ProcessId] = [int]$candidate.ParentProcessId
    }
  }

  $processes = @(
    foreach ($processId in $trackedIds) {
      $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
      if ($null -eq $process) {
        continue
      }
      [ordered]@{
        pid = $process.Id
        parentPid = if ($parentByPid.ContainsKey([int]$process.Id)) {
          $parentByPid[[int]$process.Id]
        } else {
          $null
        }
        cpuSeconds = $process.CPU
        rssBytes = $process.WorkingSet64
        handles = $process.HandleCount
        threads = if ($null -ne $process.Threads) {
          $process.Threads.Count
        } else {
          $null
        }
      }
    }
  )
  $freeMemoryBytes = $null
  $operatingSystem = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory
  if ($null -ne $operatingSystem.FreePhysicalMemory) {
    $freeMemoryBytes = [int64]$operatingSystem.FreePhysicalMemory * 1024
  }
  [ordered]@{
    sampledAt = $sampledAt
    rootPids = $rootIds
    availableMemoryBytes = $freeMemoryBytes
    processes = $processes
  } | ConvertTo-Json -Depth 4 -Compress
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds $interval
}
