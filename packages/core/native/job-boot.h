/* Optional startup observation, not a launch or a settlement. No process
 * handles but our own; no image paths or process inventory on either pipe.
 * The native layouts can change. On an unsupported layout leave tickets held. */
#include <stddef.h>
#include <winternl.h>

static BOOL job_boot_id(ULONGLONG own_birth, ULONG *id) {
  /* ProcessTelemetryIdInformation (64), PROCESS_TELEMETRY_ID_INFORMATION.
   * Require the known 96-byte header; the variable strings are irrelevant. */
  static struct {
    ULONG header_size, pid;
    ULONGLONG start_key, created, reserved[4];
    ULONG session, boot_id;
    BYTE tail[128 * 1024];
  } info;
  NTSTATUS(NTAPI *query)(HANDLE, PROCESSINFOCLASS, PVOID, ULONG, PULONG);
  FARPROC proc = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess");
  if (proc == NULL) return FALSE;
  memcpy(&query, &proc, sizeof(query));
  ULONG length = 0;
  if (query(GetCurrentProcess(), (PROCESSINFOCLASS)64, &info, sizeof(info), &length) != 0 ||
      info.header_size != 96 || length < info.header_size || length > sizeof(info) ||
      info.pid != GetCurrentProcessId() || info.created != own_birth || info.boot_id == 0)
    return FALSE;
  *id = info.boot_id;
  return TRUE;
}

static BOOL job_system_birth(ULONGLONG own_birth, ULONGLONG *birth) {
  NTSTATUS(NTAPI *query)(SYSTEM_INFORMATION_CLASS, PVOID, ULONG, PULONG);
  FARPROC proc = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQuerySystemInformation");
  if (proc == NULL) return FALSE;
  memcpy(&query, &proc, sizeof(query));
  /* One bounded snapshot. SystemProcessInformation (5) includes thread
   * records; if it does not fit we cannot corroborate the boot ID. */
  const ULONG capacity = 16 * 1024 * 1024;
  BYTE *snapshot = malloc(capacity);
  if (snapshot == NULL) return FALSE;
  ULONG length = 0;
  BOOL own = FALSE, valid = FALSE;
  *birth = 0;
  if (query(SystemProcessInformation, snapshot, capacity, &length) != 0 ||
      length > capacity) goto done;
  for (ULONG offset = 0; length - offset >= sizeof(SYSTEM_PROCESS_INFORMATION);) {
    const SYSTEM_PROCESS_INFORMATION *row = (const void *)(snapshot + offset);
    ULONG next = row->NextEntryOffset;
    if (next != 0 && (next < sizeof(*row) || next > length - offset || next % 8 != 0))
      goto done;
    /* On x64 CreateTime is at byte 32 in the SDK's reserved prefix.
     * Check CreateTime against GetProcessTimes. */
    ULONGLONG created;
    memcpy(&created, snapshot + offset + 32, sizeof(created));
    if ((ULONG_PTR)row->UniqueProcessId == GetCurrentProcessId()) {
      if (own || created != own_birth) goto done;
      own = TRUE;
    } else if ((ULONG_PTR)row->UniqueProcessId == 4) {
      const WCHAR system[] = L"System";
      const size_t bytes = sizeof(system) - sizeof(WCHAR);
      uintptr_t name = (uintptr_t)row->ImageName.Buffer;
      /* Older SDKs call InheritedFromUniqueProcessId Reserved2. */
      _Static_assert(offsetof(SYSTEM_PROCESS_INFORMATION, UniqueProcessId) + 2 * sizeof(HANDLE)
                     == offsetof(SYSTEM_PROCESS_INFORMATION, HandleCount), "parent PID slot");
      HANDLE parent;
      memcpy(&parent, snapshot + offset + offsetof(SYSTEM_PROCESS_INFORMATION, UniqueProcessId)
                      + sizeof(HANDLE), sizeof(parent));
      if (*birth || !created || parent != NULL || row->SessionId != 0 ||
          row->ImageName.Length != bytes || name < (uintptr_t)row ||
          name > (uintptr_t)(snapshot + (next ? offset + next : length)) - bytes ||
          memcmp(row->ImageName.Buffer, system, bytes) != 0) goto done;
      *birth = created;
    }
    if (next == 0) {
      valid = own && *birth != 0;
      break;
    }
    offset += next;
  }
done:
  free(snapshot);
  return valid;
}

/* A drive letter alone can be remapped. Bind to the actual volume and
 * directory from one handle. VOLUME_NAME_GUID is unavailable for SMB. */
static BOOL job_directory_id(const WCHAR *path, char out[81]) {
  HANDLE dir = CreateFileW(path, FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (dir == INVALID_HANDLE_VALUE) return FALSE;
  static WCHAR name[32768];
  FILE_STANDARD_INFO info;
  FILE_ID_INFO id;
  DWORD length = GetFinalPathNameByHandleW(dir, name, 32768, VOLUME_NAME_GUID);
  BOOL ok = length >= 49 && length < 32768 &&
            GetFileInformationByHandleEx(dir, FileStandardInfo, &info, sizeof(info)) &&
            info.Directory && !info.DeletePending &&
            GetFileInformationByHandleEx(dir, FileIdInfo, &id, sizeof(id));
  CloseHandle(dir);
  const FILE_ID_128 empty = {0};
  if (!ok || memcmp(&id.FileId, &empty, sizeof(empty)) == 0 ||
      wcsncmp(name, L"\\\\?\\Volume{", 11) || name[47] != L'}' || name[48] != L'\\')
    return FALSE;
  name[49] = 0;
  if (GetDriveTypeW(name) != DRIVE_FIXED) return FALSE;
  static const char hex[] = "0123456789abcdef";
  for (int i = 0; i < 36; ++i) {
    WCHAR c = name[11 + i];
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (c != L'-') return FALSE;
    } else if (c >= L'A' && c <= L'F') *out++ = (char)(c - L'A' + 'a');
    else if ((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f')) *out++ = (char)c;
    else return FALSE;
  }
  _Static_assert(sizeof(FILE_ID_INFO) == 24, "volume serial and 128-bit file ID");
  const BYTE *bytes = (const BYTE *)&id;
  for (size_t i = 0; i < sizeof(id); ++i) {
    *out++ = hex[bytes[i] >> 4];
    *out++ = hex[bytes[i] & 15];
  }
  *out = 0;
  return TRUE;
}

static int job_boot(const WCHAR *jobs) {
  if (wcsncmp(jobs, L"\\\\?\\", 4) || !jobs[4] || jobs[5] != L':' || jobs[6] != L'\\')
    return HELPER_EXIT_USAGE;
  FILETIME created, exited, kernel, user;
  if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user))
    return HELPER_EXIT_UNSUPPORTED;
  ULONGLONG own = ((ULONGLONG)created.dwHighDateTime << 32) | created.dwLowDateTime;
  ULONG id;
  ULONGLONG birth;
  WCHAR system[MAX_PATH];
  UINT length = GetSystemDirectoryW(system, MAX_PATH);
  char host[81], folder[81], frame[198];
  if (!length || length >= MAX_PATH || !own || !job_boot_id(own, &id) ||
      !job_system_birth(own, &birth) || !job_directory_id(system, host) ||
      !job_directory_id(jobs, folder)) return HELPER_EXIT_UNSUPPORTED;
  int size = snprintf(frame, sizeof(frame), "cx-job-v1 %08lx %016llx %s%s\n",
                      id, birth, host, folder);
  return size == (int)sizeof(frame) - 1 &&
         write_all(GetStdHandle(STD_OUTPUT_HANDLE), frame, (DWORD)size)
             ? HELPER_EXIT_OK : HELPER_EXIT_TRANSPORT_FAILED;
}
