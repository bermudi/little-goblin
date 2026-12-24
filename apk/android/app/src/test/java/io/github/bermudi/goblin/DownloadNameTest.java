package io.github.bermudi.goblin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class DownloadNameTest {
    @Test
    public void anOrdinaryNameIsKept() {
        assertEquals("report (final).pdf", DownloadName.safe("report (final).pdf"));
        assertEquals("résumé 写真.png", DownloadName.safe("résumé 写真.png"));
    }

    @Test
    public void aNameCannotLeaveDownloadsOrHide() {
        assertEquals("passwd", DownloadName.safe("../../etc/passwd"));
        assertEquals("x.txt", DownloadName.safe("C:\\temp\\x.txt"));
        assertEquals("bashrc", DownloadName.safe(".bashrc"));
        assertEquals("download", DownloadName.safe(".."));
        assertEquals("download", DownloadName.safe("  "));
        assertEquals("download", DownloadName.safe(null));
        assertEquals("a_b_c_.txt", DownloadName.safe("a:b\u0000c?.txt"));
        assertEquals("invoicefdp.exe", DownloadName.safe("invoice\u202efdp.exe"));
        assertEquals("trailing", DownloadName.safe("trailing. . "));
    }

    @Test
    public void aLongNameKeepsItsEndingWithinTheFileSystemLimit() {
        String name = DownloadName.safe("写".repeat(200) + ".pdf");
        assertTrue(name.endsWith(".pdf"));
        assertTrue(name.getBytes(StandardCharsets.UTF_8).length <= DownloadName.MAX_BYTES);
        String emoji = DownloadName.safe("😀".repeat(100));
        assertTrue(emoji.getBytes(StandardCharsets.UTF_8).length <= DownloadName.MAX_BYTES);
        assertEquals(0, emoji.length() % 2);
    }

    @Test
    public void aSecondFileOfTheSameNameIsNumbered() {
        assertEquals("report.pdf", DownloadName.numbered("report.pdf", 0));
        assertEquals("report (2).pdf", DownloadName.numbered("report.pdf", 2));
        assertEquals("notes (1)", DownloadName.numbered("notes", 1));
    }
}
