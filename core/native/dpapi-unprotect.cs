using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Ultra-tiny Win32 DPAPI CurrentUser unprotect helper (mscorlib + crypt32 + kernel32 only).
// Reads Base64 ciphertext from stdin, writes Base64 plaintext to stdout.
internal static class DpapiUnprotect {
    private const int MaxBase64Length = 1500000;
    private const uint CryptProtectUiForbidden = 0x01;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DataBlob {
        public int cbData;
        public IntPtr pbData;
    }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern bool CryptUnprotectData(
        ref DataBlob pDataIn,
        IntPtr ppszDataDescr,
        IntPtr pOptionalEntropy,
        IntPtr pvReserved,
        IntPtr pPromptStruct,
        uint dwFlags,
        out DataBlob pDataOut);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    private static void ZeroMemoryBytes(IntPtr ptr, int len) {
        if (ptr == IntPtr.Zero || len <= 0) return;
        byte[] zeros = new byte[Math.Min(len, 4096)];
        int offset = 0;
        while (offset < len) {
            int chunk = Math.Min(zeros.Length, len - offset);
            Marshal.Copy(zeros, 0, IntPtr.Add(ptr, offset), chunk);
            offset += chunk;
        }
    }

    private static int Main(string[] args) {
        bool stripPrefix5 = false;
        for (int i = 0; i < args.Length; i++) {
            if (string.Equals(args[i], "--strip-prefix-5", StringComparison.Ordinal)) {
                stripPrefix5 = true;
            }
        }

        string rawIn;
        try {
            rawIn = Console.In.ReadToEnd();
        } catch (Exception ex) {
            Console.Error.Write("stdin_error: " + ex.Message);
            return 1;
        }

        StringBuilder sb = new StringBuilder(rawIn.Length);
        for (int i = 0; i < rawIn.Length; i++) {
            char c = rawIn[i];
            if (!char.IsWhiteSpace(c)) sb.Append(c);
        }
        string clean = sb.ToString();
        if (clean.Length == 0 || clean.Length > MaxBase64Length) {
            Console.Error.Write("invalid_input_length");
            return 1;
        }

        byte[] enc;
        try {
            enc = Convert.FromBase64String(clean);
        } catch {
            Console.Error.Write("invalid_base64");
            return 1;
        }

        int offset = 0;
        int len = enc.Length;
        if (stripPrefix5) {
            if (len <= 5) {
                Array.Clear(enc, 0, enc.Length);
                Console.Error.Write("blob_too_short");
                return 1;
            }
            offset = 5;
            len -= 5;
        }

        DataBlob inBlob = new DataBlob();
        DataBlob outBlob = new DataBlob();
        try {
            inBlob.cbData = len;
            inBlob.pbData = Marshal.AllocHGlobal(len);
            Marshal.Copy(enc, offset, inBlob.pbData, len);
            Array.Clear(enc, 0, enc.Length);

            if (!CryptUnprotectData(ref inBlob, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, CryptProtectUiForbidden, out outBlob)) {
                int err = Marshal.GetLastWin32Error();
                Console.Error.Write("crypt_unprotect_failed:" + err);
                return 2;
            }

            if (outBlob.cbData <= 0 || outBlob.pbData == IntPtr.Zero) {
                Console.Error.Write("empty_output");
                return 2;
            }

            byte[] plain = new byte[outBlob.cbData];
            try {
                Marshal.Copy(outBlob.pbData, plain, 0, outBlob.cbData);
                Console.Out.Write(Convert.ToBase64String(plain));
            } finally {
                Array.Clear(plain, 0, plain.Length);
            }
            return 0;
        } catch (Exception ex) {
            Console.Error.Write("unexpected_error:" + ex.Message);
            return 2;
        } finally {
            Array.Clear(enc, 0, enc.Length);
            if (inBlob.pbData != IntPtr.Zero) {
                ZeroMemoryBytes(inBlob.pbData, inBlob.cbData);
                Marshal.FreeHGlobal(inBlob.pbData);
            }
            if (outBlob.pbData != IntPtr.Zero) {
                ZeroMemoryBytes(outBlob.pbData, outBlob.cbData);
                LocalFree(outBlob.pbData);
            }
        }
    }
}
