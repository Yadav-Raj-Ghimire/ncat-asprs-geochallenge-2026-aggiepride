;+
; :Description:
;    Burn perimeter from TWO images (pre-fire and post-fire) - no Python, no download, no
;    training. For non-experts and organisers: open your own Sentinel-2 or Landsat images in
;    ENVI, run this task (Toolbox > AggiePride > Burn Perimeter From Images, ENVI Modeler, or
;    ENVI Agent), get a shapefile polygon and the burned acres.
;
;    Rules are the same as burn_pipeline_envi (tested on 10 fires):
;      dNBR = NBR_pre - NBR_post, minus its scene median (seasonal correction)
;      permanent water (MNDWI > 0.20 on both dates) removed
;      Otsu threshold clamped to 0.10-0.30, seed-and-grow down to threshold - 0.10
;      1-px closing -> patches < MIN_HA removed -> largest burn kept -> holes filled
;
; :Bands:
;    Found automatically from the images' wavelength metadata. Without it:
;      10 bands = Sentinel-2 (B02 B03 B04 B05 B06 B07 B08 B8A B11 B12), as written by our
;                 Python download;  12/13 bands = Sentinel-2 L2A full band set;
;      7 bands  = Landsat 8/9 Collection 2 surface reflectance (B1-B7).
;    Otherwise give GREEN_BAND, NIR_BAND, SWIR1_BAND, SWIR2_BAND (0-based).
;
; :Example (IDL console):
;    e = envi()
;    pre  = e.OpenRaster('C:\data\pre.tif')
;    post = e.OpenRaster('C:\data\post.tif')
;    burn_from_images, PRE_RASTER=pre, POST_RASTER=post, ACRES=ac, SUMMARY=s
;    print, s
;-


function bfi_band, r, target_um, given, std_index
  ; 0-based band index: keyword > wavelength metadata > standard band order
  compile_opt idl2
  if n_elements(given) gt 0 then return, long(given)
  catch, err
  if err eq 0 then begin
    wl = r.METADATA['wavelength']
    catch, /CANCEL
    if n_elements(wl) eq r.NBANDS then begin
      wl = float(wl)
      if max(wl) gt 100 then wl = wl / 1000.0          ; nm -> micrometres
      !null = min(abs(wl - target_um), i)
      if abs(wl[i] - target_um) lt 0.15 then return, i
    endif
  endif else catch, /CANCEL
  case r.NBANDS of
    10: return, std_index[0]
    12: return, std_index[1]
    13: return, std_index[2]
    7:  return, std_index[3]
    else: message, 'Cannot tell which band is which (' + strtrim(r.NBANDS, 2) + $
      ' bands, no wavelengths). Set GREEN_BAND, NIR_BAND, SWIR1_BAND and SWIR2_BAND.'
  endcase
end


function bfi_core, g0, n0, w0, s0, g1, n1, w1, s1, px_m, min_ha, NO_GROW=no_grow, $
  THRESHOLD=thr, OFFSET=offset, WATER_PCT=water_pct, VALID_PCT=valid_pct, DNBR=score, $
  NBR_PRE=nbr0, NBR_POST=nbr1, WATER_MASK=water, RAW=burned, BURNED_INSIDE=inside
  ; pure IDL: band arrays (green, nir, swir1, swir2) before (0) and after (1) -> perimeter mask
  compile_opt idl2
  valid = finite(n0) and finite(s0) and finite(n1) and finite(s1) and $
    ((n0 + s0) ne 0) and ((n1 + s1) ne 0)
  water = (((g0 - w0) / (g0 + w0)) gt 0.20) and (((g1 - w1) / (g1 + w1)) gt 0.20)
  nbr0 = (n0 - s0) / (n0 + s0)
  nbr1 = (n1 - s1) / (n1 + s1)
  dnbr = nbr0 - nbr1
  bad = where(~valid or water or ~finite(dnbr), nbad)
  if nbad gt 0 then dnbr[bad] = !values.f_nan
  water_pct = 100.0 * total(water and valid) / (total(valid) > 1)
  ; usable = share of LAND pixels with a clear pre and post value (lakes/sea are not 'unusable')
  valid_pct = 100.0 * total(finite(dnbr)) / ((n_elements(dnbr) - total(water)) > 1)
  ok = where(finite(dnbr), nok)
  if nok lt 100 then message, 'Fewer than 100 usable pixels - check that the two images overlap.'
  offset = median(dnbr[ok])
  score = dnbr - offset
  t_raw = bpe_otsu((score[ok] > (-1.0)) < 1.5, -1.0, 1.5)
  thr = (t_raw > 0.10) < 0.30
  dims = size(score, /DIMENSIONS)
  burned = bytarr(dims)
  burned[ok] = score[ok] ge thr
  if ~keyword_set(no_grow) then begin
    low = (thr - 0.10) > 0.10
    if low lt thr then burned = bpe_grow(burned, score, low)
  endif
  ; perimeter = outer line with unburned islands filled (like official perimeters);
  ; inside = pixels that actually burned within it
  return, bpe_clean(byte(burned), px_m, min_ha, 0.0, CLEAN=inside)
end


function bfi_rings_geojson, uri
  ; outer ring of every polygon in a GeoJSON file, each as a [2,n] array of x/y (lon/lat)
  compile_opt idl2
  j = json_parse(strjoin(read_ascii_lines(uri), ' '))
  rings = list()
  feats = j.HasKey('features') ? j['features'] : list(j)
  foreach f, feats do begin
    g = f.HasKey('geometry') ? f['geometry'] : f
    if ~isa(g, 'HASH') then continue
    t = strlowcase(g['type'])
    c = g['coordinates']
    polys = t eq 'polygon' ? list(c) : (t eq 'multipolygon' ? c : list())
    foreach poly, polys do begin
      ring = poly[0]
      n = ring.Count()
      xy = dblarr(2, n)
      for i = 0L, n - 1 do xy[*, i] = double((ring[i]).ToArray())
      rings.Add, xy
    endforeach
  endforeach
  return, rings
end


function read_ascii_lines, uri
  compile_opt idl2
  n = file_lines(uri)
  s = strarr(n)
  openr, lun, uri, /GET_LUN
  readf, lun, s
  free_lun, lun
  return, s
end


function bfi_rings_shp, uri
  ; outer rings of every polygon in a shapefile (parts are kept; holes are filled later anyway)
  compile_opt idl2
  rings = list()
  shp = obj_new('IDLffShape', uri)
  shp.GetProperty, N_ENTITIES=n
  for i = 0L, n - 1 do begin
    ent = shp.GetEntity(i)
    v = *ent.VERTICES
    parts = [*ent.PARTS, ent.N_VERTICES]
    for k = 0, n_elements(parts) - 2 do rings.Add, v[*, parts[k]:parts[k + 1] - 1]
    shp.DestroyEntity, ent
  endfor
  obj_destroy, shp
  return, rings
end


function bfi_edge, mask, width
  ; outline of a mask, width pixels thick
  compile_opt idl2
  m = mask gt 0
  k = replicate(1b, 3, 3)
  e = m and ~erode(byte(m), k)
  for i = 2, width do e = dilate(byte(e), k)
  return, e
end


pro bfi_quicklook, swir2, nir, red, perim, ref, png
  ; false-colour picture (SWIR2-NIR-Red: burned land dark red, plants green) with our perimeter
  ; in yellow and the official perimeter in cyan. Written as PNG, no title or text baked in.
  compile_opt idl2
  dims = size(perim, /DIMENSIONS)
  rgb = bytarr(3, dims[0], dims[1])
  bands = list(swir2, nir, red)
  for b = 0, 2 do begin
    v = bands[b]
    ok = where(finite(v), nok)
    if nok eq 0 then continue
    s = v[ok[sort(v[ok])]]
    lo = s[long(0.02 * (nok - 1))] & hi = s[long(0.98 * (nok - 1))]
    rgb[b, *, *] = bytscl(v, MIN=lo, MAX=hi > (lo + 1e-6), /NAN)
  endfor
  w = (max(dims) / 600) > 2
  if n_elements(ref) gt 0 then begin
    er = where(bfi_edge(ref, w), ne_)
    if ne_ gt 0 then for b = 0, 2 do begin
      t = reform(rgb[b, *, *]) & t[er] = ([0b, 255b, 255b])[b] & rgb[b, *, *] = t
    endfor
  endif
  ep = where(bfi_edge(perim, w), np)
  if np gt 0 then for b = 0, 2 do begin
    t = reform(rgb[b, *, *]) & t[ep] = ([255b, 215b, 0b])[b] & rgb[b, *, *] = t
  endfor
  write_png, png, reverse(rgb, 3)            ; row 0 of an ENVI raster is the top
end


pro bfi_save, data, uri, sref, CLASSES=classes, COLORS=colors, NAME=name
  ; one band ENVI raster (.dat/.hdr); CLASSES + COLORS make it a classification raster
  compile_opt idl2
  foreach ext, ['', '.hdr', '.enp'] do if file_test(uri + ext) then file_delete, uri + ext, /QUIET
  meta = ENVIRasterMetadata()
  if n_elements(classes) gt 0 then begin
    meta.AddItem, 'classes', n_elements(classes)
    meta.AddItem, 'class names', classes
    meta.AddItem, 'class lookup', colors
  endif
  if n_elements(name) gt 0 then meta.AddItem, 'band names', name
  r = ENVIRaster(data, URI=uri, SPATIALREF=sref, METADATA=meta)
  r.Save
  r.Close
end


pro bfi_display, e, layers
  ; add layers to the ENVI view in order (first = bottom). Each item: hash with
  ; 'raster' or 'vector', optional 'bands', 'color', 'hide'
  compile_opt idl2
  catch, err
  if err ne 0 then begin
    catch, /CANCEL
    print, '  (display skipped: ' + !error_state.msg + ')'
    return
  endif
  view = e.GetView()
  if ~obj_valid(view) then return
  catch, /CANCEL
  foreach it, layers do begin
    catch, err
    if err eq 0 then begin
      if it.HasKey('vector') then begin
        l = view.CreateLayer(e.OpenVector(it['vector']))
        if it.HasKey('color') then l.COLOR = it['color']
        l.THICK = 2
      endif else begin
        r = isa(it['raster'], 'ENVIRaster') ? it['raster'] : e.OpenRaster(it['raster'])
        l = it.HasKey('bands') ? view.CreateLayer(r, BANDS=it['bands']) : view.CreateLayer(r)
      endelse
    endif
    catch, /CANCEL
    if it.HasKey('hide') && it['hide'] && obj_valid(l) then begin
      ; start hidden (tick it in Layer Manager); if this ENVI cannot hide layers, remove the
      ; layer but keep the raster open in the Data Manager
      catch, err
      if err eq 0 then l.HIDE = 1 else begin
        catch, /CANCEL
        catch, err2
        if err2 eq 0 then l.Close
      endelse
      catch, /CANCEL
    endif
    l = !null
  endforeach
end


pro burn_from_images, PRE_RASTER=pre, POST_RASTER=post, MIN_HA=min_ha, NO_GROW=no_grow, $
  GREEN_BAND=gb, NIR_BAND=nb, SWIR1_BAND=w1b, SWIR2_BAND=s2b, REFL_OFFSET=refl_offset, $
  OUTPUT_VECTOR_URI=vec_uri, OUTPUT_RASTER_URI=ras_uri, ACRES=acres, SUMMARY=summary, $
  REFERENCE_URI=ref_uri, REPORTED_ACRES=reported, OUTPUT_PNG_URI=png_uri, IOU=iou, $
  OUTPUT_FOLDER=out_dir, NO_DISPLAY=no_display
  compile_opt idl2
  t0 = systime(/SECONDS)
  ; helper functions (Otsu, grow, clean) live in burn_pipeline_envi.pro
  !null = where(strupcase(routine_info(/FUNCTIONS)) eq 'BPE_CLEAN', nfound)
  if nfound eq 0 then resolve_routine, 'burn_pipeline_envi', /COMPILE_FULL_FILE
  if ~obj_valid(pre) || ~obj_valid(post) then message, 'Give PRE_RASTER and POST_RASTER.'
  if n_elements(min_ha) eq 0 then min_ha = 50.0
  if n_elements(refl_offset) eq 0 then refl_offset = 0.0
  e = envi(/CURRENT)

  ; ---- 1. put the pre-fire image on the post-fire grid (if they differ)
  if pre.NCOLUMNS ne post.NCOLUMNS || pre.NROWS ne post.NROWS then begin
    gt_ = ENVITask('BuildGridDefinitionFromRaster')
    gt_.INPUT_RASTER = post
    gt_.Execute
    pre = ENVISpatialGridRaster(pre, GRID_DEFINITION=gt_.OUTPUT_GRIDDEFINITION)
  endif

  ; ---- 2. bands (std index order: S2 10-band, S2 12-band, S2 13-band, Landsat 7-band)
  ig  = bfi_band(post, 0.56, gb,  [1, 2, 2, 2])
  ir  = bfi_band(post, 0.665, !null, [2, 3, 3, 3])
  in  = bfi_band(post, 0.865, nb, [6, 8, 8, 4])
  iw1 = bfi_band(post, 1.61, w1b, [8, 10, 11, 5])
  is2 = bfi_band(post, 2.19, s2b, [9, 11, 12, 6])
  g0 = float(pre.GetData(BANDS=ig)) - refl_offset  & n0 = float(pre.GetData(BANDS=in)) - refl_offset
  w0 = float(pre.GetData(BANDS=iw1)) - refl_offset & s0 = float(pre.GetData(BANDS=is2)) - refl_offset
  g1 = float(post.GetData(BANDS=ig)) - refl_offset & n1 = float(post.GetData(BANDS=in)) - refl_offset
  w1 = float(post.GetData(BANDS=iw1)) - refl_offset & s1 = float(post.GetData(BANDS=is2)) - refl_offset

  ; ---- 3. pixel size in metres (geographic grids converted at the image centre)
  sref = post.SPATIALREF
  px = abs((sref.PIXEL_SIZE)[0])
  if px lt 0.01 then begin                      ; degrees
    lat = 0.0
    catch, err
    if err eq 0 then begin
      sref.ConvertFileToMap, post.NCOLUMNS / 2.0, post.NROWS / 2.0, mx, my
      lat = my
    endif
    catch, /CANCEL
    px = px * 111320.0 * sqrt(cos(lat * !dtor) > 0.1)
  endif
  px_ha = px * px / 1.0e4

  ; ---- 4. map the burn
  perim = bfi_core(g0, n0, w0, s0, g1, n1, w1, s1, px, min_ha, NO_GROW=no_grow, $
    THRESHOLD=thr, OFFSET=off, WATER_PCT=wpct, VALID_PCT=vpct, DNBR=score, $
    NBR_PRE=nbr0, NBR_POST=nbr1, WATER_MASK=water, RAW=raw, BURNED_INSIDE=inside)
  acres = total(perim, /DOUBLE) * px_ha * 2.47105d
  burned_acres = total(inside and perim, /DOUBLE) * px_ha * 2.47105d
  island_acres = acres - burned_acres

  ; ---- 5. outputs: one folder with every map of the analysis
  if n_elements(out_dir) eq 0 || out_dir eq '' then begin
    stamp = string(systime(/JULIAN), FORMAT='(C(CYI4.4,CMOI2.2,CDI2.2,"_",CHI2.2,CMI2.2,CSI2.2))')
    out_dir = file_dirname(post.URI) + path_sep() + 'AggiePride_burn_' + stamp
    catch, err
    if err eq 0 then file_mkdir, out_dir
    catch, /CANCEL
    if ~file_test(out_dir, /DIRECTORY, /WRITE) then begin
      out_dir = file_dirname(e.GetTemporaryFilename('.dat')) + path_sep() + 'AggiePride_burn_' + stamp
      file_mkdir, out_dir
    endif
  endif else file_mkdir, out_dir
  od = out_dir + path_sep()
  if n_elements(ras_uri) eq 0 || ras_uri eq '' then ras_uri = od + '09_burn_perimeter.dat'
  if n_elements(vec_uri) eq 0 || vec_uri eq '' then vec_uri = od + 'burn_perimeter.shp'
  if n_elements(png_uri) eq 0 || png_uri eq '' then png_uri = od + 'burn_perimeter_map.png'
  ; intermediate maps (numbered in the order of the method)
  bfi_save, nbr0, od + '03_nbr_pre.dat', sref, NAME='NBR before fire'
  bfi_save, nbr1, od + '04_nbr_post.dat', sref, NAME='NBR after fire'
  bfi_save, score, od + '05_dnbr_season_corrected.dat', sref, NAME='dNBR minus scene median'
  sev = bytarr(size(score, /DIMENSIONS))
  okp = where(finite(score), nokp)
  if nokp gt 0 then sev[okp] = 1b + (score[okp] ge -0.10) + (score[okp] ge 0.10) + $
    (score[okp] ge 0.27) + (score[okp] ge 0.44) + (score[okp] ge 0.66)
  bfi_save, sev, od + '06_burn_severity.dat', sref, NAME='USGS dNBR severity', $
    CLASSES=['No data', 'Enhanced regrowth', 'Unburned', 'Low', 'Moderate-low', $
    'Moderate-high', 'High'], COLORS=[[0, 0, 0], [0, 150, 0], [180, 180, 180], [255, 255, 115], $
    [255, 170, 0], [255, 85, 0], [168, 0, 0]]
  bfi_save, byte(water), od + '07_water_mask.dat', sref, NAME='Permanent water', $
    CLASSES=['Not water', 'Water'], COLORS=[[0, 0, 0], [0, 112, 255]]
  bfi_save, byte(raw), od + '08_burned_before_cleaning.dat', sref, NAME='Burned pixels before cleaning', $
    CLASSES=['Unclassified', 'Burned'], COLORS=[[0, 0, 0], [255, 120, 0]]
  islands = byte(perim and ~inside) + 2b * byte(inside and perim)
  bfi_save, islands, od + '10_burned_inside_perimeter.dat', sref, $
    NAME='Inside the perimeter: burned vs unburned islands', $
    CLASSES=['Outside perimeter', 'Unburned island', 'Burned'], $
    COLORS=[[0, 0, 0], [0, 200, 0], [200, 0, 0]]
  bfi_save, byte(perim), ras_uri, sref, NAME='Burn perimeter', $
    CLASSES=['Unclassified', 'Burned'], COLORS=[[0, 0, 0], [255, 0, 0]]
  cls = e.OpenRaster(ras_uri)
  vec_ok = 0b
  catch, err
  if err eq 0 then begin
    tv = ENVITask('ClassificationToShapefile')
    tv.INPUT_RASTER = cls
    tv.OUTPUT_VECTOR_URI = vec_uri
    tv.Execute
    vec_ok = 1b
  endif
  catch, /CANCEL

  ; ---- 6. compare with the official perimeter (optional) and draw a picture
  iou = !values.d_nan
  ref = !null
  cmp = []
  if n_elements(ref_uri) gt 0 && ref_uri ne '' && file_test(ref_uri) then begin
    catch, err
    if err eq 0 then begin
      ext = strlowcase((stregex(ref_uri, '\.([a-z]+)$', /EXTRACT, /SUBEXPR))[1])
      rings = ext eq 'shp' ? bfi_rings_shp(ref_uri) : bfi_rings_geojson(ref_uri)
      ; lon/lat files (GeoJSON, most NIFC downloads) are converted to the image projection
      prj = file_test(strmid(ref_uri, 0, strlen(ref_uri) - 4) + '.prj') ? $
        strjoin(read_ascii_lines(strmid(ref_uri, 0, strlen(ref_uri) - 4) + '.prj')) : ''
      geo = ext ne 'shp' || strpos(strupcase(prj), 'PROJCS') lt 0
      ref = bytarr(post.NCOLUMNS, post.NROWS)
      foreach r, rings do begin
        x = reform(double(r[0, *])) & y = reform(double(r[1, *]))
        if geo then sref.ConvertLonLatToMap, x, y, x, y
        sref.ConvertMapToFile, x, y, c, l
        idx = polyfillv(c, l, post.NCOLUMNS, post.NROWS)
        if idx[0] ge 0 then ref[idx] = 1b
      endforeach
      ref = bpe_fill_holes(ref)
      ref_ac = total(ref, /DOUBLE) * px_ha * 2.47105d
      met = bpe_metrics(perim, ref, px_ha)
      iou = met.iou
      cmp = ['Official perimeter: ' + string(ref_ac, FORMAT='(I0)') + ' acres   our map: ' + $
          string(100 * (acres - ref_ac) / (ref_ac > 1), FORMAT='(F+6.1)') + '%', $
        'Overlap IoU ' + string(met.iou, FORMAT='(F5.3)') + '  F1 ' + string(met.f1, FORMAT='(F5.3)') + $
          '  precision ' + string(met.precision, FORMAT='(F5.3)') + '  recall ' + $
          string(met.recall, FORMAT='(F5.3)'), $
        'Missed burn: ' + string(met.missed_acres, FORMAT='(I0)') + ' acres   false burn: ' + $
          string(met.false_acres, FORMAT='(I0)') + ' acres']
    endif else cmp = ['Official perimeter could not be read: ' + !error_state.msg]
    catch, /CANCEL
  endif
  if n_elements(reported) gt 0 && reported gt 0 then cmp = [cmp, 'Reported area: ' + $
    string(reported, FORMAT='(I0)') + ' acres   our map: ' + $
    string(100 * (acres - reported) / reported, FORMAT='(F+6.1)') + '%']
  catch, err
  if err eq 0 then begin
    bfi_quicklook, s1, n1, float(post.GetData(BANDS=ir)) - refl_offset, perim, ref, png_uri
  endif else png_uri = '(picture failed: ' + !error_state.msg + ')'
  catch, /CANCEL

  ; ---- 7. report (quality warnings a non-expert can act on)
  warn = []
  if vpct lt 70 then warn = [warn, 'only ' + strtrim(round(vpct), 2) + $
    '% of land pixels usable (clouds/no-data) - use clearer images']
  if thr eq 0.10 || thr eq 0.30 then warn = [warn, 'automatic threshold hit its limit (' + $
    string(thr, FORMAT='(F4.2)') + ') - burn may be weak or the season changed; check the map']
  if acres lt 100 then warn = [warn, 'very small burn (< 100 acres) - check the images cover the fire']
  if wpct gt 30 then warn = [warn, 'more than 30% water in the scene']
  lines = ['Fire perimeter (outer line, like official maps): ' + string(acres, FORMAT='(I0)') + $
      ' acres (' + string(acres / 2.47105d, FORMAT='(I0)') + ' ha)', $
    '  of which actually burned: ' + string(burned_acres, FORMAT='(I0)') + ' acres (' + $
      string(100 * burned_acres / (acres > 1d-9), FORMAT='(I0)') + '%)   unburned islands: ' + $
      string(island_acres, FORMAT='(I0)') + ' acres', $
    'Threshold (dNBR, seasonal-corrected): ' + string(thr, FORMAT='(F5.3)') + $
      '   scene median removed: ' + string(off, FORMAT='(F6.3)'), $
    'Usable land pixels: ' + string(vpct, FORMAT='(F5.1)') + '%   permanent water (excluded): ' + $
      string(wpct, FORMAT='(F5.1)') + '%', $
    'All maps saved in: ' + out_dir, $
    'Perimeter raster: ' + ras_uri, $
    'Perimeter polygon: ' + (vec_ok ? vec_uri : '(shapefile export failed - use the raster)'), $
    'Map picture (yellow = our perimeter, cyan = official): ' + png_uri, $
    'Processing time: ' + string(systime(/SECONDS) - t0, FORMAT='(F6.1)') + ' s']
  if n_elements(cmp) gt 0 then lines = [lines[0:3], cmp, lines[4:*]]
  if n_elements(warn) gt 0 then lines = [lines, 'WARNING: ' + warn] $
  else lines = [lines, 'Quality checks: OK']
  summary = strjoin(lines, string(10b))
  print, summary
  openw, lun, od + 'summary.txt', /GET_LUN
  printf, lun, transpose(lines)
  free_lun, lun

  ; ---- 8. show every map in ENVI (bottom to top); only the post image + outlines start visible
  if ~keyword_set(no_display) then begin
    nb = post.NBANDS
    fc = [is2, in, ir]             ; false colour: SWIR2, NIR, red
    items = list( $
      hash('raster', pre, 'bands', fc, 'hide', 1), $
      hash('raster', post, 'bands', fc), $
      hash('raster', od + '03_nbr_pre.dat', 'hide', 1), $
      hash('raster', od + '04_nbr_post.dat', 'hide', 1), $
      hash('raster', od + '05_dnbr_season_corrected.dat', 'hide', 1), $
      hash('raster', od + '06_burn_severity.dat', 'hide', 1), $
      hash('raster', od + '07_water_mask.dat', 'hide', 1), $
      hash('raster', od + '08_burned_before_cleaning.dat', 'hide', 1), $
      hash('raster', ras_uri, 'hide', 1), $
      hash('raster', od + '10_burned_inside_perimeter.dat', 'hide', 1))
    if n_elements(ref_uri) gt 0 && ref_uri ne '' && file_test(ref_uri) then $
      items.Add, hash('vector', ref_uri, 'color', [0, 255, 255])
    if vec_ok then items.Add, hash('vector', vec_uri, 'color', [255, 215, 0])
    bfi_display, e, items
  endif
end
