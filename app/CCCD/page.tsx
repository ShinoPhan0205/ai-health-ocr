"use client";

import { useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { upload } from "@vercel/blob/client";
import { compressPdfForClassification, renderAllPdfPages, ValidPage } from "../../lib/pdfProcessor";

type Row = { segment_index: number; pageNumber: number; hoTen: string; soCCCD: string; ngayCap: string; noiCap: string; m1: any; m2: any; selected: "m1" | "m2" };
const empty = { hoTen: "", soCCCD: "", ngayCap: "", noiCap: "" };

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, encoded] = dataUrl.split(",", 2);
  const mimeType = header.match(/data:([^;]+)/)?.[1] || "image/jpeg";
  const binary = atob(encoded || "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}

export default function CCCDPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState("Chưa có PDF phiếu khám được tải lên.");
  const [loading, setLoading] = useState(false);
  const [fileName, setFileName] = useState("");
  const [docType, setDocType] = useState<"ADULT_18" | "STUDENT">("ADULT_18");
  const [displayPages, setDisplayPages] = useState<ValidPage[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [displayIndex, setDisplayIndex] = useState(0);
  const [displayZoom, setDisplayZoom] = useState(1);
  const [displayPosition, setDisplayPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [isTabHidden, setIsTabHidden] = useState(false);
  const originalDocumentTitleRef = useRef<string | null>(null);

  useEffect(() => {
    if (originalDocumentTitleRef.current === null) originalDocumentTitleRef.current = document.title;

    const syncBackgroundState = () => {
      const hidden = document.visibilityState === "hidden";
      setIsTabHidden(hidden);
      document.title = loading
        ? hidden ? "⏳ Đang chạy nền | Trích xuất CCCD" : "⏳ Đang xử lý | Trích xuất CCCD"
        : originalDocumentTitleRef.current || "Trích xuất CCCD";
    };

    syncBackgroundState();
    document.addEventListener("visibilitychange", syncBackgroundState);
    return () => document.removeEventListener("visibilitychange", syncBackgroundState);
  }, [loading]);

  useEffect(() => () => {
    if (originalDocumentTitleRef.current !== null) document.title = originalDocumentTitleRef.current;
  }, []);

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setLoading(true); setRows([]); setDisplayPages([]); setDisplayIndex(0); setDisplayZoom(1); setDisplayPosition({ x: 0, y: 0 }); setFileName(file.name);
    try {
      setStatus("Đang nén PDF cho Key 3...");
      const compressed = await compressPdfForClassification(file);
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/\.pdf$/i, "") || "cccd";
      const blob = await upload(`ksk-temp/${crypto.randomUUID()}-${safeName}.pdf`, compressed.file, {
        access: "private", contentType: "application/pdf", handleUploadUrl: "/api/blob/upload", multipart: true
      });
      setStatus("Key 3 đang phân loại PDF...");
      const classified = await fetch("/api/classify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pathname: blob.pathname, totalPages: compressed.totalPages, docType: "CCCD" })
      });
      const classificationData = await classified.json();
      if (!classified.ok) throw new Error(classificationData?.error || "Key 3 không phân loại được PDF.");
      const classification = classificationData.classification;
      if (classification?.status !== "OK" || !Array.isArray(classification.patients)) throw new Error("Kết quả phân loại Key 3 không hợp lệ.");
      const pageNumbers = classification.patients.map((p: any) => Number(p.main_exam_pages?.[0])).filter(Number.isInteger);
      if (!pageNumbers.length) throw new Error("Key 3 không tìm thấy trang đầu hồ sơ để đọc CCCD.");
      setStatus(`Key 3 phân loại xong ${pageNumbers.length} hồ sơ. Đang render trang đầu từng hồ sơ...`);
      const pages = await renderAllPdfPages(file, (processed, total) => {
        setStatus(`Đang dựng bản xem PDF: ${processed}/${total} trang...`);
      }, {
        // Giữ bản hiển thị rõ để đối chiếu, chỉ giảm ảnh gửi M1/M2.
        displayScale: 1.8,
        displayQuality: 0.82,
        aiScale: 1.0,
        aiQuality: 0.60
      });
      setDisplayPages(pages);
      const pageByNumber = new Map<number, ValidPage>(pages.map(page => [page.pageNumber, page]));
      const drafts: Row[] = classification.patients.map((patient: any) => ({
        segment_index: Number(patient.segment_index), pageNumber: Number(patient.main_exam_pages?.[0]), ...empty, m1: null, m2: null, selected: "m1"
      }));
      const firstPatientPageIndex = pages.findIndex(page => page.pageNumber === drafts[0]?.pageNumber);
      if (firstPatientPageIndex >= 0) setDisplayIndex(firstPatientPageIndex);
      for (let start = 0; start < drafts.length; start += 15) {
        const batchRows = drafts.slice(start, start + 15).filter(row => Number.isInteger(row.pageNumber) && row.pageNumber >= 1);
        if (batchRows.length === 0) continue;
        const batch = batchRows.map(row => {
          const patient = classification.patients.find((item: any) => Number(item.segment_index) === row.segment_index);
          const pageNumber = Number(patient?.main_exam_pages?.[0]);
          const page = pageByNumber.get(pageNumber);
          if (!page) throw new Error(`Không render được trang ${pageNumber} của hồ sơ ${row.segment_index + 1}.`);
          return { segment_index: row.segment_index, base64: page.base64 };
        });
        setStatus(`M1/M2 đang đọc riêng 3 trường CCCD — hồ sơ ${start + 1}-${Math.min(start + 15, drafts.length)}/${drafts.length}...`);
        const formData = new FormData();
        formData.append("metadata", JSON.stringify({ records: batch.map(row => ({ segment_index: row.segment_index })) }));
        for (const row of batch) {
          formData.append(`image_${row.segment_index}`, dataUrlToBlob(row.base64), `cccd-${row.segment_index}.jpg`);
        }
        const response = await fetch("/api/cccd", { method: "POST", body: formData });
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error || "Không đọc được CCCD.");
        for (const model of ["m1", "m2"] as const) {
          const results = new Map((data[model]?.records || []).map((item: any) => [Number(item.segment_index), item]));
          for (const row of batchRows) row[model] = results.get(row.segment_index) || null;
        }
        for (const row of batchRows) {
          const a = row.m1 || {}; const b = row.m2 || {};
          row.hoTen = a.hoTen || b.hoTen || ""; row.soCCCD = a.soCCCD || b.soCCCD || ""; row.ngayCap = a.ngayCap || b.ngayCap || ""; row.noiCap = a.noiCap || b.noiCap || "";
          if (!data.m1?.available && data.m2?.available) row.selected = "m2";
        }
      }
      setRows(drafts);
      setSelectedIndex(0);
      setStatus(`Hoàn tất CCCD: ${drafts.length} hồ sơ. M1/M2 chỉ xử lý Số CCCD, Ngày cấp, Nơi cấp.`);
    } catch (error: any) {
      setStatus(`Lỗi: ${error?.message || "Không xử lý được PDF."}`);
    } finally { setLoading(false); event.target.value = ""; }
  }

  function updateRow(index: number, field: keyof typeof empty, value: string) {
    setRows(current => current.map((row, i) => i === index ? { ...row, [field]: value } : row));
  }

  function selectRow(index: number) {
    setSelectedIndex(index);
    const pageNumber = rows[index]?.pageNumber;
    const nextDisplayIndex = displayPages.findIndex(page => page.pageNumber === pageNumber);
    if (nextDisplayIndex >= 0) setDisplayIndex(nextDisplayIndex);
    setDisplayZoom(1);
    setDisplayPosition({ x: 0, y: 0 });
  }

  function changeDisplayPage(nextIndex: number) {
    const boundedIndex = Math.max(0, Math.min(displayPages.length - 1, nextIndex));
    setDisplayIndex(boundedIndex);
    const pageNumber = displayPages[boundedIndex]?.pageNumber;
    const nextRowIndex = rows.findIndex(row => row.pageNumber === pageNumber);
    if (nextRowIndex >= 0) setSelectedIndex(nextRowIndex);
    setDisplayPosition({ x: 0, y: 0 });
  }

  function handleDisplayZoom(delta: number) {
    setDisplayZoom(current => Math.max(0.5, Math.min(5, Number((current + delta).toFixed(2)))));
  }

  function resetDisplayZoom() {
    setDisplayZoom(1);
    setDisplayPosition({ x: 0, y: 0 });
  }

  function handleDisplayMouseDown(event: React.MouseEvent<HTMLDivElement>) {
    setIsDragging(true);
    setDragStart({ x: event.clientX - displayPosition.x, y: event.clientY - displayPosition.y });
  }

  function handleDisplayMouseMove(event: React.MouseEvent<HTMLDivElement>) {
    if (!isDragging) return;
    setDisplayPosition({ x: event.clientX - dragStart.x, y: event.clientY - dragStart.y });
  }

  function handleDisplayWheel(event: React.WheelEvent<HTMLDivElement>) {
    event.preventDefault();
    handleDisplayZoom(event.deltaY < 0 ? 0.25 : -0.25);
  }

  function chooseModel(index: number, model: "m1" | "m2") {
    setRows(current => current.map((row, i) => {
      if (i !== index) return row;
      const result = row[model] || {};
      return { ...row, selected: model, hoTen: result.hoTen || row.hoTen, soCCCD: result.soCCCD || row.soCCCD, ngayCap: result.ngayCap || row.ngayCap, noiCap: result.noiCap || row.noiCap };
    }));
  }

  function exportExcel() {
    const ws = XLSX.utils.aoa_to_sheet([["STT", "Họ và tên", "Số CCCD", "Ngày cấp", "Nơi cấp"], ...rows.map((row, index) => [index + 1, row.hoTen, row.soCCCD, row.ngayCap, row.noiCap])]);
    ws["!cols"] = [{ wch: 8 }, { wch: 30 }, { wch: 20 }, { wch: 18 }, { wch: 48 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "CCCD");
    const baseName = fileName.replace(/\.pdf$/i, "").replace(/[\\/:*?"<>|]+/g, "_") || "ket-qua";
    XLSX.writeFile(wb, `form-xuat-CCCD-${baseName}.xlsx`);
  }

  return <main className="cccdPage">
    <header className="cccdHeader"><div><div className="cccdEyebrow">CÔNG CỤ BỔ TRỢ</div><h1>Trích xuất thông tin CCCD</h1><p>Tách riêng dữ liệu định danh từ phiếu khám — không ảnh hưởng quy trình xử lý chính.</p></div></header>
    <nav className="cccdMainNav"><a href="/">← Phiếu khám chính</a><span>Công cụ riêng · Không ảnh hưởng dữ liệu phiếu khám</span></nav>
    <section className="cccdUploadCard">
      <div className="cccdCardTitle"><div><h2>Tải phiếu khám</h2><p>Key 3 phân loại hồ sơ, M1 và M2 chỉ đọc ba trường CCCD.</p></div><span className="cccdPrivacy">🔒 Xử lý riêng</span></div>
      <div className="cccdControls"><label className="cccdSelectLabel">Loại phiếu<select value={docType} onChange={e => setDocType(e.target.value as typeof docType)} disabled={loading}><option value="ADULT_18">Người lớn</option><option value="STUDENT">Học sinh</option></select></label>
        <label className={`cccdDrop ${loading ? "isLoading" : ""}`}><span className="cccdUploadIcon">↑</span><span><b>{loading ? "Đang xử lý PDF..." : "Chọn PDF phiếu khám"}</b><small>Định dạng PDF · tải lên riêng cho công cụ này</small></span><input type="file" accept="application/pdf" onChange={handleFile} disabled={loading} hidden /></label>
      </div>
      <div className={`cccdStatus ${loading ? "working" : rows.length ? "success" : ""}`}><span className="cccdStatusDot"/><span>{isTabHidden && loading ? "Đang chạy nền · " : ""}{status}</span></div>
    </section>
    {rows.length > 0 && <section className="cccdWorkspace">
      <aside className="cccdList"><div className="cccdListHead">Danh sách <b>({rows.length})</b></div><div className="cccdListItems">{rows.map((row, index) => <button key={row.segment_index} className={`cccdListItem ${selectedIndex === index ? "selected" : ""}`} onClick={() => selectRow(index)}><span>{row.hoTen || `Hồ sơ ${String(index + 1).padStart(2, "0")}`}</span><small>Trang {row.pageNumber}</small></button>)}</div></aside>
      <section className="cccdPdf">
        <div className="cccdPdfHead">
          <div className="cccdPdfNavigation">
            <button type="button" onClick={() => changeDisplayPage(displayIndex - 1)} disabled={displayIndex === 0}>←</button>
            <b>Trang {displayPages[displayIndex]?.pageNumber ?? "-"} (ảnh {displayIndex + 1}/{displayPages.length})</b>
            <button type="button" onClick={() => changeDisplayPage(displayIndex + 1)} disabled={displayIndex >= displayPages.length - 1}>→</button>
          </div>
          <div className="cccdPdfZoom">
            <button type="button" onClick={() => handleDisplayZoom(-0.25)}>−</button>
            <button type="button" onClick={resetDisplayZoom}>{Math.round(displayZoom * 100)}%</button>
            <button type="button" onClick={() => handleDisplayZoom(0.25)}>＋</button>
          </div>
        </div>
        <div className="cccdPdfViewport" onMouseDown={handleDisplayMouseDown} onMouseMove={handleDisplayMouseMove} onMouseUp={() => setIsDragging(false)} onMouseLeave={() => setIsDragging(false)} onWheel={handleDisplayWheel} style={{ cursor: isDragging ? "grabbing" : "grab" }}>
          {displayPages[displayIndex]?.displayBase64 && <img src={displayPages[displayIndex].displayBase64} alt={`Trang PDF ${displayPages[displayIndex].pageNumber}`} draggable={false} style={{ transform: `translate(${displayPosition.x}px, ${displayPosition.y}px) scale(${displayZoom})` }} />}
        </div>
      </section>
      <section className="cccdDetail"><div className="cccdDetailHead"><span>Chi tiết CCCD</span><small>Hồ sơ {selectedIndex + 1}</small></div>{rows[selectedIndex] && <div className="cccdDetailBody"><div className="cccdChoice"><button className={rows[selectedIndex].selected === "m1" ? "chosen" : ""} onClick={() => chooseModel(selectedIndex, "m1")}>Chọn kết quả M1<br/>cho hồ sơ này</button><button className={rows[selectedIndex].selected === "m2" ? "chosen" : ""} onClick={() => chooseModel(selectedIndex, "m2")}>Chọn kết quả M2<br/>cho hồ sơ này</button></div>
        {["hoTen", "soCCCD", "ngayCap", "noiCap"].map(key => <label className="cccdDetailField" key={key}>{key === "hoTen" ? "HỌ VÀ TÊN" : key === "soCCCD" ? "SỐ CCCD" : key === "ngayCap" ? "NGÀY CẤP" : "NƠI CẤP"}<textarea rows={2} value={rows[selectedIndex][key as keyof typeof empty]} onChange={e => updateRow(selectedIndex, key as keyof typeof empty, e.target.value)} /></label>)}
        <div className="cccdModelCards"><div><b>M1</b><span>{rows[selectedIndex].m1?.available === false ? rows[selectedIndex].m1.error : rows[selectedIndex].m1?.soCCCD || "Chưa đọc được"}</span></div><div><b>M2</b><span>{rows[selectedIndex].m2?.available === false ? rows[selectedIndex].m2.error : rows[selectedIndex].m2?.soCCCD || "Chưa đọc được"}</span></div></div>
        <button className="cccdExport" onClick={exportExcel}>⇩ Xuất Excel · {rows.length} hồ sơ</button>
      </div>}</section>
    </section>}
  </main>;
}
