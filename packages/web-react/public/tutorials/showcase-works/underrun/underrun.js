/*
 * UNDERRUN — WebGL Real-Time Dynamic Lighting Action Shooter
 * Upstream: https://github.com/phoboslab/underrun (MIT License)
 * Copyright (c) 2018 Dominic Szablewski (phoboslab.org)
 * Music: Andreas Lösch (no-fate.net)
 * Audio Synth: Sonant-X (zlib License — Nicolas Vanhoren, Marcus Geelnard, Jake Taylor)
 *
 * Offline showcase adaptation:
 * - Instant live 3D WebGL server-room attract scene on load (no black intro wait)
 * - Aspect-aware projection & exact world-to-screen mouse aiming
 * - Localized Chinese cyber terminal & minimal responsive HUD
 * - Sandbox-safe WebAudio resume, mute control, and showcase verification API
 */
(function () {
	'use strict';

	var udef,
		_math = Math,
		_document = document,
		_window = window,
		_temp;

	var c = _document.getElementById('c'),
		a = _document.getElementById('a'),
		hudLevelEl = _document.getElementById('hud-level'),
		hudCpusEl = _document.getElementById('hud-cpus'),
		hudHealthEl = _document.getElementById('hud-health'),
		hudBarEl = _document.getElementById('hud-bar'),
		startOverlayEl = _document.getElementById('start-overlay'),
		victoryOverlayEl = _document.getElementById('victory-overlay'),
		helpModalEl = _document.getElementById('help-modal'),
		damageFlashEl = _document.getElementById('damage-flash'),
		webglFallbackEl = _document.getElementById('webgl-fallback'),
		btnStartEl = _document.getElementById('btn-start'),
		btnVictoryRestartEl = _document.getElementById('btn-victory-restart'),
		btnMuteEl = _document.getElementById('btn-mute'),
		btnMuteLabelEl = _document.getElementById('btn-mute-label'),
		btnRestartEl = _document.getElementById('btn-restart'),
		btnHelpEl = _document.getElementById('btn-help'),
		btnHelpCloseEl = _document.getElementById('btn-help-close');

	var keys = {37: 0, 38: 0, 39: 0, 40: 0, 512: 0},
		key_up = 38,
		key_down = 40,
		key_left = 37,
		key_right = 39,
		key_shoot = 512,
		key_convert = {65: 37, 87: 38, 68: 39, 83: 40},
		mouse_x = 0,
		mouse_y = 0,
		has_mouse_moved = false;

	var touch_active = false,
		touch_move_x = 0,
		touch_move_z = 0;

	var time_elapsed = 0.016,
		time_last = performance.now(),
		title_time = 0,
		title_spark_timer = 0,
		frame_count = 0,
		loop_running = false;

	var game_mode = 'title', // 'title' | 'playing' | 'respawning' | 'victory'
		help_open = false,
		low_shield_warned = false,
		reload_timeout_id = 0,
		damage_flash_timeout_id = 0,
		level_load_seq = 0,
		texture_loaded = false,
		level_loaded = false;

	var level_width = 64,
		level_height = 64,
		level_data = new Uint8Array(level_width * level_height),
		cpus_total = 0,
		cpus_rebooted = 0,
		current_level = 1,
		total_levels = 3,
		entity_player = null,
		entities = [],
		entities_to_kill = [],
		attract_focus_x = 0,
		attract_focus_z = 0,
		attract_cpu_positions = [];

	// =========================================================================
	// Deterministic PRNG (source/random.js)
	// =========================================================================
	var rand_high = 0xBADC0FFE,
		rand_low = 0x49616E42;

	function random_int(min, max) {
		rand_high = ((rand_high << 16) + (rand_high >> 16) + rand_low) & 0xffffffff;
		rand_low = (rand_low + rand_high) & 0xffffffff;
		var n = (rand_high >>> 0) / 0xffffffff;
		return (min + n * (max - min + 1)) | 0;
	}

	function random_seed(seed) {
		rand_high = seed || 0xBADC0FFE;
		rand_low = seed ^ 0x49616E42;
	}

	function array_rand(array) {
		return array[random_int(0, array.length - 1)];
	}

	// =========================================================================
	// WebGL Real-Time Dynamic Point Light Renderer (source/renderer.js)
	// =========================================================================
	var gl = null,
		webgl_active = false,
		vertex_buffer,
		shader_program,
		texture_size = 1024,
		tile_size = 16,
		tile_fraction = tile_size / texture_size,
		px_nudge = 0.5 / texture_size,
		max_verts = 1024 * 64,
		num_verts = 0,
		level_num_verts = 0,
		buffer_data = new Float32Array(max_verts * 8),
		light_uniform,
		proj_uniform,
		max_lights = 16,
		num_lights = 0,
		last_frame_lights = 0,
		light_data = new Float32Array(max_lights * 7),
		proj_scale_x = 0.977,
		proj_scale_y = 1.303,
		camera_x = 0,
		camera_y = 0,
		camera_z = 0,
		camera_shake = 0,
		camera_uniform;

	var shader_varying =
		'precision highp float;' +
		'varying vec3 vl;' +
		'varying vec2 vuv;';

	var vertex_shader =
		shader_varying +
		'attribute vec3 p;' +
		'attribute vec2 uv;' +
		'attribute vec3 n;' +
		'uniform vec3 cam;' +
		'uniform vec2 projScale;' +
		'uniform float l[7*' + max_lights + '];' +
		'const mat4 v=mat4(1.,0.,0.,0., 0.,.707,.707,0., 0.,-.707,.707,0., 0.,-22.627,-22.627,1.);' +
		'void main(void){' +
			'vl=vec3(0.36,0.43,0.74);' +
			'for(int i=0; i<' + max_lights + '; i++) {' +
				'vec3 lp=vec3(l[i*7],l[i*7+1],l[i*7+2]);' +
				'vec3 delta=lp-p;' +
				'float dist=max(length(delta),0.5);' +
				'vl+=vec3(l[i*7+3],l[i*7+4],l[i*7+5])' +
					'*max(dot(n,delta/dist),0.)' +
					'*(1./(l[i*7+6]*dist));' +
			'}' +
			'vuv=uv;' +
			'mat4 r=mat4(projScale.x,0.,0.,0., 0.,projScale.y,0.,0., 0.,0.,-1.,-1., 0.,0.,-2.,0.);' +
			'gl_Position=r*v*(vec4(p+cam,1.));' +
		'}';

	var fragment_shader =
		shader_varying +
		'uniform sampler2D s;' +
		'void main(void){' +
			'vec4 t=texture2D(s,vuv);' +
			'if(t.a<.8) discard;' +
			'if(t.r>0.95&&t.g>0.25&&t.b==0.0){' +
				'gl_FragColor=t;' +
			'}else{' +
				'gl_FragColor=t*vec4(vl,1.);' +
				'gl_FragColor.rgb*=smoothstep(148.,16.,gl_FragCoord.z/gl_FragCoord.w);' +
			'}' +
			'gl_FragColor.rgb=floor(gl_FragColor.rgb*10.0)/10.0;' +
		'}';

	function compile_shader(shader_type, shader_source) {
		var shader = gl.createShader(shader_type);
		gl.shaderSource(shader, shader_source);
		gl.compileShader(shader);
		return shader;
	}

	function enable_vertex_attrib(attrib_name, count, vertex_size, offset) {
		var location = gl.getAttribLocation(shader_program, attrib_name);
		if (location >= 0) {
			gl.enableVertexAttribArray(location);
			gl.vertexAttribPointer(location, count, gl.FLOAT, false, vertex_size * 4, offset * 4);
		}
	}

	function resize_canvas() {
		var vw = _math.max(1, _window.innerWidth || 320);
		var vh = _math.max(1, _window.innerHeight || 180);
		var aspect = vw / vh;

		// Crisp retro pixel scale adapted to desktop & mobile viewports
		var targetShort = 240;
		var w, h;
		if (aspect >= 1) {
			h = targetShort;
			w = _math.min(640, _math.max(240, _math.round(h * aspect)));
			proj_scale_y = 1.46;
			proj_scale_x = proj_scale_y / (w / h);
		} else {
			w = _math.min(260, _math.max(180, _math.round(targetShort * 0.92)));
			h = _math.min(560, _math.max(240, _math.round(w / aspect)));
			proj_scale_x = 1.08;
			proj_scale_y = proj_scale_x * (w / h);
		}

		if (c.width !== w || c.height !== h) {
			c.width = w;
			c.height = h;
		}
		if (!has_mouse_moved) {
			mouse_x = c.width * 0.62;
			mouse_y = c.height * 0.44;
		}
		if (gl && webgl_active) {
			gl.viewport(0, 0, c.width, c.height);
		}
	}

	function renderer_init() {
		var glOpts = {
			alpha: false,
			antialias: false,
			depth: true,
			preserveDrawingBuffer: true
		};
		try {
			gl = c.getContext('webgl', glOpts) || c.getContext('experimental-webgl', glOpts);
		} catch (e) {
			gl = null;
		}

		if (!gl) {
			webgl_active = false;
			if (webglFallbackEl) webglFallbackEl.style.display = 'flex';
			return false;
		}

		vertex_buffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, vertex_buffer);
		gl.bufferData(gl.ARRAY_BUFFER, buffer_data, gl.DYNAMIC_DRAW);

		shader_program = gl.createProgram();
		gl.attachShader(shader_program, compile_shader(gl.VERTEX_SHADER, vertex_shader));
		gl.attachShader(shader_program, compile_shader(gl.FRAGMENT_SHADER, fragment_shader));
		gl.linkProgram(shader_program);
		gl.useProgram(shader_program);

		camera_uniform = gl.getUniformLocation(shader_program, 'cam');
		light_uniform = gl.getUniformLocation(shader_program, 'l');
		proj_uniform = gl.getUniformLocation(shader_program, 'projScale');

		gl.enable(gl.DEPTH_TEST);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

		enable_vertex_attrib('p', 3, 8, 0);
		enable_vertex_attrib('uv', 2, 8, 3);
		enable_vertex_attrib('n', 3, 8, 5);

		webgl_active = true;
		resize_canvas();
		return true;
	}

	function renderer_bind_image(image) {
		if (!gl || !webgl_active) return;
		var texture_2d = gl.TEXTURE_2D;
		gl.bindTexture(texture_2d, gl.createTexture());
		gl.texImage2D(texture_2d, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
		gl.texParameteri(texture_2d, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.texParameteri(texture_2d, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(texture_2d, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(texture_2d, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	}

	function renderer_prepare_frame() {
		num_verts = level_num_verts;
		num_lights = 0;

		for (var i = 0; i < max_lights; i++) {
			var idx = i * 7;
			light_data[idx] = 0;
			light_data[idx + 1] = -9999;
			light_data[idx + 2] = 0;
			light_data[idx + 3] = 0;
			light_data[idx + 4] = 0;
			light_data[idx + 5] = 0;
			light_data[idx + 6] = 1;
		}
	}

	function renderer_end_frame() {
		if (!gl || !webgl_active) return;
		last_frame_lights = num_lights;

		gl.uniform3f(camera_uniform, camera_x, camera_y - 10, camera_z - 30);
		gl.uniform2f(proj_uniform, proj_scale_x, proj_scale_y);
		gl.uniform1fv(light_uniform, light_data);

		gl.clearColor(0.015, 0.025, 0.05, 1);
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

		if (num_verts > 0) {
			gl.bufferSubData(gl.ARRAY_BUFFER, 0, buffer_data.subarray(0, num_verts * 8));
			gl.drawArrays(gl.TRIANGLES, 0, num_verts);
		}
	}

	function push_quad(x1, y1, z1, x2, y2, z2, x3, y3, z3, x4, y4, z4, nx, ny, nz, tile) {
		if (num_verts + 6 > max_verts) return;
		var u = tile * tile_fraction + px_nudge;
		buffer_data.set([
			x1, y1, z1, u, 0, nx, ny, nz,
			x2, y2, z2, u + tile_fraction - px_nudge, 0, nx, ny, nz,
			x3, y3, z3, u, 1, nx, ny, nz,
			x2, y2, z2, u + tile_fraction - px_nudge, 0, nx, ny, nz,
			x3, y3, z3, u, 1, nx, ny, nz,
			x4, y4, z4, u + tile_fraction - px_nudge, 1, nx, ny, nz
		], num_verts * 8);
		num_verts += 6;
	}

	function push_sprite(x, y, z, tile) {
		if (
			_math.abs(-x - camera_x) < 128 &&
			_math.abs(-z - camera_z) < 128
		) {
			var tilt = 3 + (camera_z + z) / 12;
			push_quad(x, y + 6, z, x + 6, y + 6, z, x, y, z + tilt, x + 6, y, z + tilt, 0, 0, 1, tile);
		}
	}

	function push_floor(x, z, tile) {
		push_quad(x, 0, z, x + 8, 0, z, x, 0, z + 8, x + 8, 0, z + 8, 0, 1, 0, tile);
	}

	function push_block(x, z, tile_top, tile_sites) {
		var y = ~[8, 9, 17].indexOf(tile_sites) ? 16 : 8;
		push_quad(x, y, z, x + 8, y, z, x, y, z + 8, x + 8, y, z + 8, 0, 1, 0, tile_top);
		push_quad(x + 8, y, z, x + 8, y, z + 8, x + 8, 0, z, x + 8, 0, z + 8, 1, 0, 0, tile_sites);
		push_quad(x, y, z + 8, x + 8, y, z + 8, x, 0, z + 8, x + 8, 0, z + 8, 0, 0, 1, tile_sites);
		push_quad(x, y, z, x, y, z + 8, x, 0, z, x, 0, z + 8, -1, 0, 0, tile_sites);
	}

	function push_light(x, y, z, r, g, b, falloff) {
		var safeFalloff = _math.max(falloff, 0.004);
		var max_light_distance = 128 + 1 / safeFalloff;
		if (
			num_lights < max_lights &&
			_math.abs(-x - camera_x) < max_light_distance &&
			_math.abs(-z - camera_z) < max_light_distance
		) {
			light_data.set([x, y, z, r, g, b, safeFalloff], num_lights * 7);
			num_lights++;
		}
	}

	function project_world_to_canvas(wx, wy, wz) {
		var dx = wx + camera_x;
		var dy = wy + (camera_y - 10);
		var dz = wz + (camera_z - 30);

		var vx = dx;
		var vy = 0.707 * dy - 0.707 * dz - 22.627;
		var vz = 0.707 * dy + 0.707 * dz - 22.627;

		var cw = -vz;
		if (_math.abs(cw) < 0.001) cw = 0.001;
		var ndcX = (proj_scale_x * vx) / cw;
		var ndcY = (proj_scale_y * vy) / cw;

		return {
			x: (ndcX * 0.5 + 0.5) * c.width,
			y: (0.5 - ndcY * 0.5) * c.height
		};
	}

	// =========================================================================
	// Entities (source/entity*.js)
	// =========================================================================
	class entity_t {
		constructor(x, y, z, friction, sprite, init_param) {
			var t = this;
			t.x = x; t.y = y; t.z = z;
			t.vx = t.vy = t.vz = t.ax = t.ay = t.az = 0;
			t.f = friction;
			t.s = sprite;
			t.h = 5;
			t._dead = false;

			t._init(init_param);
			entities.push(t);
		}

		_init() {}

		_update() {
			var t = this,
				last_x = t.x,
				last_z = t.z;

			t.vx += t.ax * time_elapsed - t.vx * _math.min(t.f * time_elapsed, 1);
			t.vy += t.ay * time_elapsed - t.vy * _math.min(t.f * time_elapsed, 1);
			t.vz += t.az * time_elapsed - t.vz * _math.min(t.f * time_elapsed, 1);

			t.x += t.vx * time_elapsed;
			t.y += t.vy * time_elapsed;
			t.z += t.vz * time_elapsed;

			if (t._collides(t.x, last_z)) {
				t._did_collide(t.x, t.y);
				t.x = last_x;
				t.vx = 0;
			}

			if (t._collides(t.x, t.z)) {
				t._did_collide(t.x, t.y);
				t.z = last_z;
				t.vz = 0;
			}
		}

		_collides(x, z) {
			return (
				level_data[(x >> 3) + (z >> 3) * level_width] > 7 ||
				level_data[((x + 6) >> 3) + (z >> 3) * level_width] > 7 ||
				level_data[((x + 6) >> 3) + ((z + 4) >> 3) * level_width] > 7 ||
				level_data[(x >> 3) + ((z + 4) >> 3) * level_width] > 7
			);
		}

		_spawn_particles(amount) {
			for (var i = 0; i < amount; i++) {
				var particle = new entity_particle_t(this.x, 0, this.z, 1, 30);
				particle.vx = (_math.random() - 0.5) * 128;
				particle.vy = _math.random() * 96;
				particle.vz = (_math.random() - 0.5) * 128;
			}
		}

		_did_collide() {}
		_check() {}

		_receive_damage(from, amount) {
			this.h -= amount;
			if (this.h <= 0) {
				this._kill();
			}
		}

		_kill() {
			if (!this._dead) {
				this._dead = true;
				entities_to_kill.push(this);
			}
		}

		_render() {
			var t = this;
			push_sprite(t.x - 1, t.y, t.z, t.s);
		}
	}

	class entity_player_t extends entity_t {
		_init() {
			this._bob = 0;
			this._last_shot = 0;
			this._last_damage = 0;
			this._frame = 0;
			this._muzzle_flash = 0;
		}

		_update() {
			var t = this,
				speed = 128;

			t._muzzle_flash = _math.max(0, t._muzzle_flash - time_elapsed);

			if (game_mode !== 'playing') {
				t.ax = 0;
				t.az = 0;
				t.vx *= 0.85;
				t.vz *= 0.85;
				var idleAngle = _math.sin(title_time * 0.7) * 0.75 + 0.4;
				t.s = 18 + (((idleAngle / _math.PI) * 4 + 10.5) % 8) | 0;
				t.y = _math.sin(title_time * 2.4) * 0.16;
				super._update();
				return;
			}

			var ax = keys[key_left] ? -speed : keys[key_right] ? speed : 0;
			var az = keys[key_up] ? -speed : keys[key_down] ? speed : 0;
			if (touch_active) {
				ax = touch_move_x * speed;
				az = touch_move_z * speed;
			}
			t.ax = ax;
			t.az = az;

			var screenPos = project_world_to_canvas(t.x + 3, t.y + 3, t.z + 3);
			var angle = _math.atan2(mouse_y - screenPos.y, mouse_x - screenPos.x);
			t.s = 18 + (((angle / _math.PI) * 4 + 10.5) % 8) | 0;

			t._bob += time_elapsed * 1.75 * (_math.abs(t.vx) + _math.abs(t.vz));
			t.y = _math.sin(t._bob) * 0.25;

			t._last_damage -= time_elapsed;
			t._last_shot -= time_elapsed;

			if ((keys[key_shoot] || touch_active) && t._last_shot < 0) {
				audio_play(audio_sfx_shoot);
				new entity_plasma_t(t.x, 0, t.z, 0, 26, angle + _math.random() * 0.2 - 0.11);
				t._last_shot = 0.1;
				t._muzzle_flash = 0.055;
			}

			super._update();
		}

		_render() {
			this._frame++;
			if (this._last_damage < 0 || this._frame % 6 < 4) {
				super._render();
			}
			push_light(this.x + 2, 5, this.z + 6, 1.12, 0.62, 0.16, 0.032);
			if (this._muzzle_flash > 0) {
				push_light(this.x + 2, 5, this.z + 6, 1.6, 0.92, 0.35, 0.026);
			}
		}

		_kill() {
			if (this._dead) return;
			super._kill();
			this.h = 0;
			this.y = 10;
			this.z += 5;
			game_mode = 'respawning';
			sync_hud();
			terminal_show_notice(
				'部署中断：机体信号丢失\n' +
				'正在回滚至扇区快照并重新投放...'
			);
			clearTimeout(reload_timeout_id);
			reload_timeout_id = setTimeout(function () {
				if (game_mode === 'respawning') {
					game_mode = 'playing';
					reload_level();
				}
			}, 2600);
		}

		_receive_damage(from, amount) {
			if (game_mode !== 'playing') return;
			if (this._last_damage < 0) {
				audio_play(audio_sfx_hurt);
				super._receive_damage(from, amount);
				this._last_damage = 2;
				trigger_damage_flash();
				sync_hud();
				if (this.h > 0 && this.h <= 2 && !low_shield_warned) {
					low_shield_warned = true;
					terminal_show_notice(
						'护盾告警：外骨骼完整性跌破临界值\n' +
						'请规避哨兵火力并拾取绿色修复单元'
					);
				}
			}
		}
	}

	class entity_cpu_t extends entity_t {
		_init() {
			this._animation_time = 0;
		}

		_render() {
			this._animation_time += time_elapsed;
			push_block(this.x, this.z, 4, 17);
			var intensity = this.h === 5
				? 0.018 + _math.sin(this._animation_time * 10 + _math.random() * 2) * 0.008
				: 0.01;
			if (this.h === 5) {
				push_light(this.x + 4, 5, this.z + 12, 0.22, 0.52, 1.15, intensity);
			} else {
				push_light(this.x + 4, 5, this.z + 12, 0.16, 1.0, 0.65, intensity);
			}
		}

		_check(other) {
			if (game_mode !== 'playing') return;
			if (this.h === 5 && other instanceof entity_player_t) {
				this.h = 10;
				cpus_rebooted++;
				sync_hud();

				var reboot_message =
					'正在写入核心重启指令..._校验通过\n' +
					'核心节点已恢复在线\n';

				if (cpus_total - cpus_rebooted > 0) {
					terminal_show_notice(
						reboot_message +
						'当前扇区尚有 ' + (cpus_total - cpus_rebooted) + ' 个离线节点待重启'
					);
				} else {
					if (current_level < total_levels) {
						terminal_show_notice(
							reboot_message +
							'本扇区全部节点同步完成\n' +
							'正在三角定位下一跳坐标...__目标已锁定\n' +
							'启动扇区跃迁...',
							next_level
						);
					} else {
						terminal_show_notice(
							reboot_message +
							'全集群核心节点已上线 · 信号同步完成',
							next_level
						);
					}
				}
				audio_play(audio_sfx_beep);
			}
		}
	}

	class entity_plasma_t extends entity_t {
		_init(angle) {
			var speed = 96;
			this.vx = _math.cos(angle) * speed;
			this.vz = _math.sin(angle) * speed;
		}

		_render() {
			super._render();
			push_light(this.x, 4, this.z + 6, 1.1, 0.3, 0.12, 0.036);
		}

		_did_collide() {
			this._kill();
		}

		_check(other) {
			if (other instanceof entity_spider_t || other instanceof entity_sentry_t) {
				audio_play(audio_sfx_hit);
				other._receive_damage(this, 1);
				this._kill();
			}
		}
	}

	class entity_spider_t extends entity_t {
		_init() {
			this._animation_time = 0;
			this._select_target_counter = 0;
			this._target_x = this.x;
			this._target_z = this.z;
		}

		_update() {
			var t = this;
			if (game_mode !== 'playing' || !entity_player) {
				t._animation_time += time_elapsed * 0.45;
				t.s = 27 + (((t._animation_time * 15) | 0) % 3);
				return;
			}

			var txd = t.x - t._target_x,
				tzd = t.z - t._target_z,
				xd = t.x - entity_player.x,
				zd = t.z - entity_player.z,
				dist = _math.sqrt(xd * xd + zd * zd);

			t._select_target_counter -= time_elapsed;

			if (t._select_target_counter < 0 && dist < 64) {
				t._select_target_counter = _math.random() * 0.5 + 0.3;
				t._target_x = entity_player.x;
				t._target_z = entity_player.z;
			}

			t.ax = _math.abs(txd) > 2 ? (txd > 0 ? -160 : 160) : 0;
			t.az = _math.abs(tzd) > 2 ? (tzd > 0 ? -160 : 160) : 0;

			super._update();
			t._animation_time += time_elapsed;
			t.s = 27 + (((t._animation_time * 15) | 0) % 3);
		}

		_receive_damage(from, amount) {
			super._receive_damage(from, amount);
			this.vx = from.vx;
			this.vz = from.vz;
			this._spawn_particles(5);
		}

		_check(other) {
			if (other instanceof entity_spider_t) {
				var axis = _math.abs(other.x - this.x) > _math.abs(other.z - this.z) ? 'x' : 'z',
					amount = this[axis] > other[axis] ? 0.6 : -0.6;
				this['v' + axis] += amount;
				other['v' + axis] -= amount;
			} else if (other instanceof entity_player_t && game_mode === 'playing') {
				this.vx *= -1.5;
				this.vz *= -1.5;
				other._receive_damage(this, 1);
			}
		}

		_kill() {
			super._kill();
			new entity_explosion_t(this.x, 0, this.z, 0, 26);
			camera_shake = 1;
			audio_play(audio_sfx_explode);
		}
	}

	class entity_sentry_t extends entity_t {
		_init() {
			this._select_target_counter = 0;
			this._target_x = this.x;
			this._target_z = this.z;
			this.h = 20;
		}

		_update() {
			var t = this;
			if (game_mode !== 'playing' || !entity_player) {
				return;
			}

			var txd = t.x - t._target_x,
				tzd = t.z - t._target_z,
				xd = t.x - entity_player.x,
				zd = t.z - entity_player.z,
				dist = _math.sqrt(xd * xd + zd * zd);

			t._select_target_counter -= time_elapsed;

			if (t._select_target_counter < 0) {
				if (dist < 64) {
					t._select_target_counter = _math.random() * 0.5 + 0.3;
					t._target_x = entity_player.x;
					t._target_z = entity_player.z;
				}
				if (dist < 48) {
					var angle = _math.atan2(entity_player.z - this.z, entity_player.x - this.x);
					new entity_sentry_plasma_t(t.x, 0, t.z, 0, 26, angle + _math.random() * 0.2 - 0.11);
				}
			}

			if (dist > 24) {
				t.ax = _math.abs(txd) > 2 ? (txd > 0 ? -48 : 48) : 0;
				t.az = _math.abs(tzd) > 2 ? (tzd > 0 ? -48 : 48) : 0;
			} else {
				t.ax = t.az = 0;
			}

			super._update();
		}

		_receive_damage(from, amount) {
			super._receive_damage(from, amount);
			this.vx = from.vx * 0.1;
			this.vz = from.vz * 0.1;
			this._spawn_particles(3);
		}

		_kill() {
			super._kill();
			new entity_explosion_t(this.x, 0, this.z, 0, 26);
			camera_shake = 3;
			audio_play(audio_sfx_explode);
		}
	}

	class entity_sentry_plasma_t extends entity_t {
		_init(angle) {
			var speed = 64;
			this.vx = _math.cos(angle) * speed;
			this.vz = _math.sin(angle) * speed;
		}

		_render() {
			super._render();
			push_light(this.x, 4, this.z + 6, 1.5, 0.22, 0.12, 0.038);
		}

		_did_collide() {
			this._kill();
		}

		_check(other) {
			if (other instanceof entity_player_t && game_mode === 'playing') {
				other._receive_damage(this, 1);
				this._kill();
			}
		}
	}

	class entity_particle_t extends entity_t {
		_init() {
			this._lifetime = 2.4;
		}

		_update() {
			this.ay = -320;
			if (this.y < 0) {
				this.y = 0;
				this.vy = -this.vy * 0.96;
			}
			super._update();
			this._lifetime -= time_elapsed;
			if (this._lifetime < 0) {
				this._kill();
			}
		}
	}

	class entity_health_t extends entity_t {
		_render() {
			super._render();
			push_light(this.x + 2, 3, this.z + 4, 0.18, 0.9, 0.45, 0.075);
		}

		_check(other) {
			if (game_mode !== 'playing') return;
			if (other instanceof entity_player_t) {
				this._kill();
				if (other.h < 5) {
					other.h += 1;
					if (other.h > 2) low_shield_warned = false;
					sync_hud();
					terminal_show_notice('纳米修复单元已接入 · 护盾恢复至 ' + other.h + '/5');
				}
				audio_play(audio_sfx_pickup);
			}
		}
	}

	class entity_explosion_t extends entity_t {
		_init() {
			this._lifetime = 1;
		}

		_update() {
			super._update();
			this._lifetime -= time_elapsed;
			if (this._lifetime < 0) {
				this._kill();
			}
		}

		_render() {
			push_light(this.x, 4, this.z + 6, 1.15, 0.72, 0.3, 0.075 * _math.max(0.08, 1 - this._lifetime));
		}
	}

	// =========================================================================
	// Sonant-X Reduced Synthesizer (source/sonantx-reduced.js)
	// =========================================================================
	var sonantxr_generate_song, sonantxr_generate_sound;

	(function () {
		var WAVE_SPS = 44100;
		var MAX_TIME = 24;

		function osc_sin(value) { return _math.sin(value * 6.283184); }
		function osc_square(value) { return osc_sin(value) < 0 ? -1 : 1; }
		function osc_saw(value) { return (value % 1) - 0.5; }
		function osc_tri(value) { var v2 = (value % 1) * 4; return v2 < 2 ? v2 - 1 : 3 - v2; }
		var oscillators = [osc_sin, osc_square, osc_saw, osc_tri];

		function getnotefreq(n) {
			return 0.00390625 * _math.pow(1.059463094, n - 128);
		}

		function generateBuffer(samples) {
			return {
				left: new Float32Array(samples),
				right: new Float32Array(samples)
			};
		}

		function applyDelay(chnBuf, waveSamples, instr, rowLen) {
			var p1 = (instr.fx_delay_time * rowLen) >> 1;
			var t1 = instr.fx_delay_amt / 255;
			var n1 = 0;
			while (n1 < waveSamples - p1) {
				var b1 = n1;
				var l = n1 + p1;
				chnBuf.left[l] += chnBuf.right[b1] * t1;
				chnBuf.right[l] += chnBuf.left[b1] * t1;
				n1++;
			}
		}

		function getAudioBuffer(ctx, mixBuf) {
			var buffer = ctx.createBuffer(2, mixBuf.left.length, WAVE_SPS);
			buffer.getChannelData(0).set(mixBuf.left);
			buffer.getChannelData(1).set(mixBuf.right);
			return buffer;
		}

		var SoundGenerator = function (ctx, instr, rowLen) {
			this.ctx = ctx;
			this.instr = instr;
			this.rowLen = rowLen || 5605;
			this.osc_lfo = oscillators[instr.lfo_waveform];
			this.osc1 = oscillators[instr.osc1_waveform];
			this.osc2 = oscillators[instr.osc2_waveform];
			this.attack = instr.env_attack;
			this.sustain = instr.env_sustain;
			this.release = instr.env_release;
			this.panFreq = _math.pow(2, instr.fx_pan_freq - 8) / this.rowLen;
			this.lfoFreq = _math.pow(2, instr.lfo_freq - 8) / this.rowLen;
		};

		SoundGenerator.prototype._genSound = function (n, chnBuf, currentpos) {
			var c1 = 0, c2 = 0;
			var o1t = getnotefreq(n + (this.instr.osc1_oct - 8) * 12 + this.instr.osc1_det) * (1 + 0.0008 * this.instr.osc1_detune);
			var o2t = getnotefreq(n + (this.instr.osc2_oct - 8) * 12 + this.instr.osc2_det) * (1 + 0.0008 * this.instr.osc2_detune);
			var q = this.instr.fx_resonance / 255;
			var low = 0, band = 0;
			var chnbufLength = chnBuf.left.length;
			var numSamples = this.attack + this.sustain + this.release - 1;

			for (var j = numSamples; j >= 0; --j) {
				var k = j + currentpos;
				var lfor = (this.osc_lfo(k * this.lfoFreq) * this.instr.lfo_amt) / 512 + 0.5;
				var e = 1;
				if (j < this.attack) {
					e = j / this.attack;
				} else if (j >= this.attack + this.sustain) {
					e -= (j - this.attack - this.sustain) / this.release;
				}

				var t = o1t;
				if (this.instr.lfo_osc1_freq) t += lfor;
				if (this.instr.osc1_xenv) t *= e * e;
				c1 += t;
				var rsample = this.osc1(c1) * this.instr.osc1_vol;

				t = o2t;
				if (this.instr.osc2_xenv) t *= e * e;
				c2 += t;
				rsample += this.osc2(c2) * this.instr.osc2_vol;

				if (this.instr.noise_fader) {
					rsample += (2 * _math.random() - 1) * this.instr.noise_fader * e;
				}
				rsample *= e / 255;

				var f = this.instr.fx_freq;
				if (this.instr.lfo_fx_freq) f *= lfor;
				f = 1.5 * _math.sin((f * 3.141592) / WAVE_SPS);
				low += f * band;
				var high = q * (rsample - band) - low;
				band += f * high;
				switch (this.instr.fx_filter) {
					case 1: rsample = high; break;
					case 2: rsample = low; break;
					case 3: rsample = band; break;
					case 4: rsample = low + high; break;
					default:
				}

				t = (osc_sin(k * this.panFreq) * this.instr.fx_pan_amt) / 512 + 0.5;
				rsample *= 0.00476 * this.instr.env_master;

				if (k < chnbufLength) {
					chnBuf.left[k] += rsample * (1 - t);
					chnBuf.right[k] += rsample * t;
				}
			}
		};

		SoundGenerator.prototype._createAudioBuffer = function (n, callBack) {
			var bufferSize = (this.attack + this.sustain + this.release - 1) + 32 * this.rowLen;
			var buffer = generateBuffer(bufferSize);
			this._genSound(n, buffer, 0);
			applyDelay(buffer, bufferSize, this.instr, this.rowLen);
			callBack(getAudioBuffer(this.ctx, buffer));
		};

		var MusicGenerator = function (ctx, song) {
			this.ctx = ctx;
			this.song = song;
			this.waveSize = WAVE_SPS * song.songLen;
		};

		MusicGenerator.prototype._generateTrack = function (instr, mixBuf, callBack) {
			var self = this;
			var chnBuf = generateBuffer(this.waveSize);
			var waveSamples = self.waveSize,
				rowLen = self.song.rowLen,
				endPattern = self.song.endPattern,
				soundGen = new SoundGenerator(self.ctx, instr, rowLen);
			var currentpos = 0, p = 0, row = 0;

			var recordSounds = function () {
				var beginning = Date.now();
				while (true) {
					if (row === 32) {
						row = 0;
						p += 1;
						continue;
					}
					if (p === endPattern - 1) {
						return finalize();
					}
					var cp = instr.p[p];
					if (cp) {
						var n = instr.c[cp - 1].n[row];
						if (n) {
							soundGen._genSound(n, chnBuf, currentpos);
						}
					}
					currentpos += rowLen;
					row += 1;
					if (Date.now() - beginning > MAX_TIME) {
						setTimeout(recordSounds, 0);
						return;
					}
				}
			};

			var finalize = function () {
				applyDelay(chnBuf, waveSamples, instr, rowLen);
				for (var b2 = 0; b2 < waveSamples; b2++) {
					mixBuf.left[b2] += chnBuf.left[b2];
					mixBuf.right[b2] += chnBuf.right[b2];
				}
				callBack();
			};

			recordSounds();
		};

		MusicGenerator.prototype._createAudioBuffer = function (callBack) {
			var self = this;
			var mixBuf = generateBuffer(this.waveSize);
			var track = 0;

			var nextTrack = function () {
				if (track < self.song.songData.length) {
					track += 1;
					self._generateTrack(self.song.songData[track - 1], mixBuf, nextTrack);
				} else {
					callBack(getAudioBuffer(self.ctx, mixBuf));
				}
			};
			nextTrack();
		};

		sonantxr_generate_song = function (ctx, song_data, callback) {
			var music_generator = new MusicGenerator(ctx, song_data);
			music_generator._createAudioBuffer(callback);
		};

		sonantxr_generate_sound = function (ctx, instrument, note, callback) {
			var sound_generator = new SoundGenerator(ctx, instrument);
			sound_generator._createAudioBuffer(note, callback);
		};
	})();

	// =========================================================================
	// Original Soundtrack & Sound Effects (music-dark-meat-beat.js & sound-effects.js)
	// =========================================================================
	var music_dark_meat_beat = {
		rowLen: 5513,
		endPattern: 25,
		songData: [
			{
				osc1_oct: 7, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 255, osc1_waveform: 2,
				osc2_oct: 8, osc2_det: 0, osc2_detune: 18, osc2_xenv: 0, osc2_vol: 255, osc2_waveform: 3,
				noise_fader: 0, env_attack: 21074, env_sustain: 56363, env_release: 100000, env_master: 199,
				fx_filter: 2, fx_freq: 948, fx_resonance: 92, fx_delay_time: 7, fx_delay_amt: 60,
				fx_pan_freq: 3, fx_pan_amt: 100, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 7, lfo_amt: 138, lfo_waveform: 3,
				p: [2, 3, 4, 5, 2, 3, 4, 5, 2, 3, 4, 5, 2, 3, 4, 5, 2, 3, 4, 5, 2, 3, 4, 5],
				c: [
					{n: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [122,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,121,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [114,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [119,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,121,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [114,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,117,0,0,0,0,0,0,0]}
				]
			},
			{
				osc1_oct: 7, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 192, osc1_waveform: 3,
				osc2_oct: 4, osc2_det: 0, osc2_detune: 0, osc2_xenv: 0, osc2_vol: 57, osc2_waveform: 0,
				noise_fader: 0, env_attack: 100, env_sustain: 150, env_release: 13636, env_master: 191,
				fx_filter: 2, fx_freq: 5839, fx_resonance: 254, fx_delay_time: 4, fx_delay_amt: 121,
				fx_pan_freq: 6, fx_pan_amt: 147, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 6, lfo_amt: 195, lfo_waveform: 0,
				p: [2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2],
				c: [
					{n: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [131,0,131,0,131,0,0,0,133,0,134,0,134,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}
				]
			},
			{
				osc1_oct: 7, osc1_det: 2, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 196, osc1_waveform: 0,
				osc2_oct: 7, osc2_det: 0, osc2_detune: 0, osc2_xenv: 1, osc2_vol: 255, osc2_waveform: 0,
				noise_fader: 0, env_attack: 100, env_sustain: 0, env_release: 3636, env_master: 254,
				fx_filter: 2, fx_freq: 612, fx_resonance: 254, fx_delay_time: 6, fx_delay_amt: 27,
				fx_pan_freq: 0, fx_pan_amt: 0, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0,
				p: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
				c: [
					{n: [140,0,0,0,0,0,0,0,140,0,0,0,0,0,0,0,140,0,0,0,0,0,0,0,140,0,0,0,0,0,0,0]}
				]
			},
			{
				osc1_oct: 7, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 77, osc1_waveform: 1,
				osc2_oct: 2, osc2_det: 0, osc2_detune: 188, osc2_xenv: 0, osc2_vol: 7, osc2_waveform: 0,
				noise_fader: 21, env_attack: 53732, env_sustain: 0, env_release: 14545, env_master: 13,
				fx_filter: 0, fx_freq: 0, fx_resonance: 240, fx_delay_time: 2, fx_delay_amt: 222,
				fx_pan_freq: 3, fx_pan_amt: 47, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0,
				p: [0, 0, 0, 0, 2, 4, 2, 3, 2, 4, 2, 3, 2, 4, 2, 3, 2, 4, 2, 3, 2, 4, 2, 3],
				c: [
					{n: [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [131,0,131,0,131,0,0,0,133,0,134,0,134,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [131,0,131,0,131,0,0,0,136,0,134,0,133,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]},
					{n: [131,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}
				]
			},
			{
				osc1_oct: 5, osc1_det: 0, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 20, osc1_waveform: 0,
				osc2_oct: 7, osc2_det: 0, osc2_detune: 0, osc2_xenv: 1, osc2_vol: 7, osc2_waveform: 0,
				noise_fader: 178, env_attack: 0, env_sustain: 6338, env_release: 15454, env_master: 100,
				fx_filter: 3, fx_freq: 4352, fx_resonance: 240, fx_delay_time: 4, fx_delay_amt: 99,
				fx_pan_freq: 0, fx_pan_amt: 20, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 7, lfo_amt: 64, lfo_waveform: 0,
				p: [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1],
				c: [
					{n: [0,0,0,0,0,0,0,0,137,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,137,0,0,0,0,0,0,0]}
				]
			},
			{
				osc1_oct: 8, osc1_det: 0, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 82, osc1_waveform: 2,
				osc2_oct: 8, osc2_det: 0, osc2_detune: 0, osc2_xenv: 0, osc2_vol: 0, osc2_waveform: 0,
				noise_fader: 125, env_attack: 100, env_sustain: 0, env_release: 9090, env_master: 232,
				fx_filter: 3, fx_freq: 5200, fx_resonance: 63, fx_delay_time: 4, fx_delay_amt: 131,
				fx_pan_freq: 0, fx_pan_amt: 0, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0,
				p: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
				c: [
					{n: [141,141,141,141,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}
				]
			}
		],
		songLen: 101
	};

	var sound_terminal = {
		osc1_oct: 6, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 0, osc1_waveform: 0,
		osc2_oct: 10, osc2_det: 0, osc2_detune: 0, osc2_xenv: 0, osc2_vol: 168, osc2_waveform: 3,
		noise_fader: 0, env_attack: 351, env_sustain: 0, env_release: 444, env_master: 192,
		fx_filter: 2, fx_freq: 7355, fx_resonance: 130, fx_delay_time: 3, fx_delay_amt: 36,
		fx_pan_freq: 0, fx_pan_amt: 0, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0
	};

	var sound_shoot = {
		osc1_oct: 7, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 192, osc1_waveform: 0,
		osc2_oct: 2, osc2_det: 0, osc2_detune: 0, osc2_xenv: 0, osc2_vol: 192, osc2_waveform: 0,
		noise_fader: 28, env_attack: 269, env_sustain: 0, env_release: 444, env_master: 255,
		fx_filter: 0, fx_freq: 272, fx_resonance: 25, fx_delay_time: 5, fx_delay_amt: 29,
		fx_pan_freq: 0, fx_pan_amt: 47, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0
	};

	var sound_hit = {
		osc1_oct: 8, osc1_det: 0, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 160, osc1_waveform: 3,
		osc2_oct: 8, osc2_det: 0, osc2_detune: 0, osc2_xenv: 1, osc2_vol: 99, osc2_waveform: 2,
		noise_fader: 60, env_attack: 50, env_sustain: 200, env_release: 6800, env_master: 125,
		fx_filter: 4, fx_freq: 11025, fx_resonance: 254, fx_delay_time: 0, fx_delay_amt: 13,
		fx_pan_freq: 5, fx_pan_amt: 0, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 4, lfo_amt: 60, lfo_waveform: 0
	};

	var sound_beep = {
		osc1_oct: 10, osc1_det: 0, osc1_detune: 0, osc1_xenv: 0, osc1_vol: 192, osc1_waveform: 2,
		osc2_oct: 6, osc2_det: 0, osc2_detune: 9, osc2_xenv: 0, osc2_vol: 192, osc2_waveform: 1,
		noise_fader: 0, env_attack: 137, env_sustain: 2000, env_release: 4611, env_master: 140,
		fx_filter: 1, fx_freq: 982, fx_resonance: 89, fx_delay_time: 6, fx_delay_amt: 25,
		fx_pan_freq: 6, fx_pan_amt: 77, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 3, lfo_amt: 69, lfo_waveform: 0
	};

	var sound_hurt = {
		osc1_oct: 7, osc1_det: 3, osc1_detune: 140, osc1_xenv: 1, osc1_vol: 232, osc1_waveform: 3,
		osc2_oct: 6, osc2_det: 0, osc2_detune: 9, osc2_xenv: 0, osc2_vol: 30, osc2_waveform: 1,
		noise_fader: 17, env_attack: 4611, env_sustain: 1403, env_release: 34215, env_master: 256,
		fx_filter: 4, fx_freq: 948, fx_resonance: 196, fx_delay_time: 0, fx_delay_amt: 0,
		fx_pan_freq: 0, fx_pan_amt: 1, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 13, lfo_amt: 255, lfo_waveform: 2
	};

	var sound_pickup = {
		osc1_oct: 5, osc1_det: 0, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 97, osc1_waveform: 0,
		osc2_oct: 8, osc2_det: 0, osc2_detune: 0, osc2_xenv: 1, osc2_vol: 204, osc2_waveform: 0,
		noise_fader: 0, env_attack: 4298, env_sustain: 927, env_release: 1403, env_master: 255,
		fx_filter: 2, fx_freq: 484, fx_resonance: 134, fx_delay_time: 3, fx_delay_amt: 35,
		fx_pan_freq: 4, fx_pan_amt: 72, lfo_osc1_freq: 0, lfo_fx_freq: 1, lfo_freq: 6, lfo_amt: 231, lfo_waveform: 0
	};

	var sound_explode = {
		osc1_oct: 8, osc1_det: 0, osc1_detune: 0, osc1_xenv: 1, osc1_vol: 147, osc1_waveform: 1,
		osc2_oct: 6, osc2_det: 0, osc2_detune: 0, osc2_xenv: 1, osc2_vol: 159, osc2_waveform: 1,
		noise_fader: 255, env_attack: 197, env_sustain: 1234, env_release: 21759, env_master: 232,
		fx_filter: 2, fx_freq: 1052, fx_resonance: 255, fx_delay_time: 4, fx_delay_amt: 73,
		fx_pan_freq: 3, fx_pan_amt: 25, lfo_osc1_freq: 0, lfo_fx_freq: 0, lfo_freq: 0, lfo_amt: 0, lfo_waveform: 0
	};

	// =========================================================================
	// Sandbox-Safe WebAudio Controller (source/audio.js)
	// =========================================================================
	var audio_ctx = null,
		audio_master_gain = null,
		audio_initialized = false,
		audio_music_started = false,
		audio_muted = false,
		audio_sfx_shoot = null,
		audio_sfx_hit = null,
		audio_sfx_hurt = null,
		audio_sfx_beep = null,
		audio_sfx_pickup = null,
		audio_sfx_terminal = null,
		audio_sfx_explode = null;

	function ensure_audio_unlocked() {
		var AudioCtor = _window.AudioContext || _window.webkitAudioContext;
		if (!AudioCtor) return;

		try {
			if (!audio_ctx) {
				audio_ctx = new AudioCtor();
				audio_master_gain = audio_ctx.createGain();
				audio_master_gain.gain.value = audio_muted ? 0 : 0.7;
				audio_master_gain.connect(audio_ctx.destination);
			}
			if (audio_ctx.state === 'suspended' && typeof audio_ctx.resume === 'function') {
				var p = audio_ctx.resume();
				if (p && typeof p.catch === 'function') {
					p.catch(function () {});
				}
			}
			if (!audio_initialized) {
				audio_initialized = true;
				sonantxr_generate_sound(audio_ctx, sound_shoot, 140, function (buf) { audio_sfx_shoot = buf; });
				sonantxr_generate_sound(audio_ctx, sound_hit, 134, function (buf) { audio_sfx_hit = buf; });
				sonantxr_generate_sound(audio_ctx, sound_beep, 173, function (buf) { audio_sfx_beep = buf; });
				sonantxr_generate_sound(audio_ctx, sound_hurt, 144, function (buf) { audio_sfx_hurt = buf; });
				sonantxr_generate_sound(audio_ctx, sound_pickup, 156, function (buf) { audio_sfx_pickup = buf; });
				sonantxr_generate_sound(audio_ctx, sound_terminal, 156, function (buf) { audio_sfx_terminal = buf; });
				sonantxr_generate_sound(audio_ctx, sound_explode, 114, function (buf) { audio_sfx_explode = buf; });
				sonantxr_generate_song(audio_ctx, music_dark_meat_beat, function (buf) {
					if (!audio_music_started) {
						audio_music_started = true;
						audio_play(buf, true);
					}
				});
			}
		} catch (e) {
			// Swallow audio policy or sandbox exceptions cleanly
		}
	}

	function audio_play(buffer, loop) {
		if (!buffer || !audio_ctx || !audio_master_gain) return;
		try {
			if (audio_ctx.state === 'suspended') return;
			var source = audio_ctx.createBufferSource();
			source.buffer = buffer;
			source.loop = Boolean(loop);
			source.connect(audio_master_gain);
			source.start(0);
		} catch (e) {
			// Ignore playback errors in restricted audio environments
		}
	}

	function set_muted(nextMuted) {
		audio_muted = Boolean(nextMuted);
		if (audio_master_gain && audio_ctx) {
			try {
				audio_master_gain.gain.setValueAtTime(audio_muted ? 0 : 0.7, audio_ctx.currentTime);
			} catch (e) {
				audio_master_gain.gain.value = audio_muted ? 0 : 0.7;
			}
		}
		if (!audio_muted && game_mode === 'playing') {
			ensure_audio_unlocked();
		}
		sync_hud();
		return audio_muted;
	}

	function toggle_mute(forceMuted) {
		var next = typeof forceMuted === 'boolean' ? forceMuted : !audio_muted;
		return set_muted(next);
	}

	// =========================================================================
	// Localized Cyber Terminal (source/terminal.js)
	// =========================================================================
	var terminal_text_ident = '&gt; ',
		terminal_text_buffer = [],
		terminal_line_wait = 75,
		terminal_timeout_id = 0,
		terminal_hide_timeout = 0;

	var terminal_text_outro =
		'全集群卫星链路已上线\n' +
		'正在建立加密回传通道...__连接已建立\n' +
		'正在接收底层遥测数据...__\n' +
		'任务结论：3 座底层机房全部核心节点同步完成\n' +
		'失控哨兵与自动化防线已恢复受控状态\n' +
		'致谢：Dominic Szablewski (phoboslab/underrun) & Andreas Lösch\n' +
		'传输结束 // END OF TRANSMISSION';

	function terminal_show() {
		clearTimeout(terminal_hide_timeout);
		if (!a) return;
		a.style.display = 'block';
		a.style.opacity = '1';
	}

	function terminal_hide() {
		if (!a) return;
		a.style.opacity = '0';
		clearTimeout(terminal_hide_timeout);
		terminal_hide_timeout = setTimeout(function () {
			if (a) a.style.display = 'none';
		}, 650);
	}

	function terminal_cancel() {
		clearTimeout(terminal_timeout_id);
	}

	function terminal_prepare_text(text) {
		return text.replace(/_/g, '\n\n\n\n').split('\n');
	}

	function terminal_write_text(lines, callback) {
		if (lines.length) {
			terminal_write_line(lines.shift(), terminal_write_text.bind(null, lines, callback));
		} else if (callback) {
			callback();
		}
	}

	function terminal_write_line(line, callback) {
		if (terminal_text_buffer.length > 6) {
			terminal_text_buffer.shift();
		}
		if (line) {
			audio_play(audio_sfx_terminal);
			terminal_text_buffer.push(terminal_text_ident + line);
			if (a) {
				a.innerHTML = '<div>' + terminal_text_buffer.join('&nbsp;</div><div>') + '<b>█</b></div>';
			}
		}
		terminal_timeout_id = setTimeout(callback, terminal_line_wait);
	}

	function terminal_show_notice(notice, callback) {
		if (!a) {
			if (callback) callback();
			return;
		}
		a.innerHTML = '';
		terminal_text_buffer = [];
		terminal_cancel();
		terminal_show();
		terminal_write_text(terminal_prepare_text(notice), function () {
			terminal_timeout_id = setTimeout(function () {
				terminal_hide();
				if (callback) callback();
			}, 2200);
		});
	}

	function terminal_run_outro() {
		game_mode = 'victory';
		if (c) c.style.opacity = '0.45';
		if (victoryOverlayEl) victoryOverlayEl.classList.add('open');
		if (!a) return;
		a.innerHTML = '';
		terminal_text_buffer = [];
		terminal_cancel();
		terminal_show();
		terminal_write_text(terminal_prepare_text(terminal_text_outro));
		sync_hud();
	}

	// =========================================================================
	// HUD & Overlays Synchronization
	// =========================================================================
	function trigger_damage_flash() {
		if (!damageFlashEl) return;
		damageFlashEl.classList.add('active');
		clearTimeout(damage_flash_timeout_id);
		damage_flash_timeout_id = setTimeout(function () {
			if (damageFlashEl) damageFlashEl.classList.remove('active');
		}, 180);
	}

	function sync_hud() {
		if (hudLevelEl) {
			hudLevelEl.textContent = '0' + current_level + '/0' + total_levels;
		}
		if (hudCpusEl) {
			hudCpusEl.textContent = cpus_rebooted + '/' + cpus_total;
			hudCpusEl.classList.toggle('ok', cpus_total > 0 && cpus_rebooted >= cpus_total);
			hudCpusEl.classList.toggle('amber', !(cpus_total > 0 && cpus_rebooted >= cpus_total));
		}
		if (hudHealthEl) {
			var hp = entity_player ? _math.max(0, _math.min(5, entity_player.h)) : 0;
			var pips = hudHealthEl.children;
			hudHealthEl.classList.toggle('low', hp <= 2);
			for (var i = 0; i < pips.length; i++) {
				pips[i].classList.toggle('filled', i < hp);
			}
		}
		if (btnMuteEl && btnMuteLabelEl) {
			btnMuteEl.classList.toggle('muted', audio_muted);
			btnMuteLabelEl.textContent = audio_muted ? '开启音效' : '静音';
		}
	}

	function set_help_open(open) {
		help_open = Boolean(open);
		if (helpModalEl) {
			helpModalEl.classList.toggle('open', help_open);
		}
		if (help_open) {
			clear_input_state();
		}
	}

	function clear_input_state() {
		keys[37] = 0;
		keys[38] = 0;
		keys[39] = 0;
		keys[40] = 0;
		keys[key_shoot] = 0;
		touch_active = false;
		touch_move_x = 0;
		touch_move_z = 0;
	}

	// =========================================================================
	// Embedded Local Asset Mirrors (byte-identical to m/*.png)
	// Used automatically under opaque-origin sandbox iframes where cross-origin
	// image tainting would block WebGL texImage2D / Canvas getImageData.
	// =========================================================================
	var EMBEDDED_ASSETS = {
		q2: 'data:image/png;base64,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',
		l1: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABABAMAAABYR2ztAAAAElBMVEUAAAD///+AgIAAAP//AAAA/wDq69svAAAA6ElEQVR4Xu3UwW3EMAwFUUMdfKoBazpwCSkh/TeTEILBi74S7G5y2jn58EBRNuDjlb1rAFsgKf4aMH4Gz+9AhgezeAIEgNiAhDod6AW4O82EoVlNq6/ZBBSwtwmBhgd9gmsJgGEn+CUL4EGFmDlQr/MBQIY4zAH3fpEPa3Al+PgGXY9NAARQwFxhC8h2YPWiGzMPlCnMEQXskggJBYBYgDHBLFbgUhW/m9DXOyiABOYWTVEfxYFlDUYACZr50YxImEBZWABSXwBGcO7+REPSDVAMCwIc+EwAR9sdkTWzJDBBTTDVi/q/vgBfjzV1ggn/6AAAAABJRU5ErkJggg==',
		l2: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABABAMAAABYR2ztAAAAElBMVEUAAAD///+AgIAAAP//AAAA/wDq69svAAABAUlEQVR4XuXUQarDMAwE0I9vMEr+Ppob5P6Xqz3gGFdKsgiFQmfV0kc0skv+fieFNVv/wC387qhposDoCMChNLBUsCeAMBeQzMBaAVsAUEmeMMVih3tAxzHCz0Av+Q64mAv0Nc+fUAECKARgbECZgaLFxyELJHkMioN9nlty7QWw6WA/ClgjkJQU2MS3dM17MEaQZ6DHQocbALAlBUVTjyzm+xvAHHNcAiN9AiQ0wtQhAVq9kNSXZMTEPZQMIK5JrHdAXKeR3MUActltOuhG8hL0uek/ikctASUHuABHB/ZMHTC2GImAMKagv/hKZVd5DkjYqJ93VZ6Cf3xwxLiEL8sLKdZGVgXUmbgAAAAASUVORK5CYII=',
		l3: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABABAMAAABYR2ztAAAAElBMVEUAAAD///+AgIAAAP//AAAA/wDq69svAAAAqklEQVR4Xu3TQQrDMAwEQOMfrOLe6/2B//+5slCLFIpEET0EsqegDI4tR+0vuUPlGYAJAAHoEwNgAKBYBHjYjAEyQJZAvskpwEKjGsFpEegC7XfQqVAPAvSKv4didOCV8+klOCVJ7soGS1WcY7LLAb4DbCANfnzCVCIdDKw3eGywhkC2QraH/BRpH9JOZndRuO74jyoOL6rDWx+9fLoPqw7vqA6vInDJ3HkBbzYsjBMM35MAAAAASUVORK5CYII='
	};

	function is_opaque_origin() {
		try {
			return _window.origin === 'null' || _window.location.protocol === 'file:';
		} catch (e) {
			return true;
		}
	}

	// =========================================================================
	// Level Loading & Game Loop (source/game.js)
	// =========================================================================
	function load_image(name, callback) {
		var embedded = EMBEDDED_ASSETS[name];
		var useEmbeddedOnly = is_opaque_origin() && Boolean(embedded);
		var img = new Image();
		var fellBack = false;

		img.onload = function () {
			try {
				callback.call(img, img);
			} catch (err) {
				if (!fellBack && embedded) {
					fellBack = true;
					var fallbackImg = new Image();
					fallbackImg.onload = function () {
						callback.call(fallbackImg, fallbackImg);
					};
					fallbackImg.src = embedded;
				}
			}
		};

		img.onerror = function () {
			if (!fellBack && embedded) {
				fellBack = true;
				img.src = embedded;
			}
		};

		img.src = useEmbeddedOnly ? embedded : ('m/' + name + '.png');
	}

	function next_level(callback) {
		if (current_level >= total_levels) {
			if (entity_player) entities_to_kill.push(entity_player);
			terminal_run_outro();
		} else {
			current_level++;
			load_level(current_level, true, callback);
		}
	}

	function load_level(id, showNotice, callback) {
		var seq = ++level_load_seq;
		clearTimeout(reload_timeout_id);
		low_shield_warned = false;
		random_seed(0xBADC0DE1 + id);

		load_image('l' + id, function () {
			if (seq !== level_load_seq) return;

			entities = [];
			entities_to_kill = [];
			attract_cpu_positions = [];
			num_verts = 0;
			num_lights = 0;
			cpus_total = 0;
			cpus_rebooted = 0;
			level_data.fill(0);

			var off = _document.createElement('canvas');
			off.width = off.height = level_width;
			var ctx2d = off.getContext('2d');
			ctx2d.drawImage(this, 0, 0);
			var pixels = ctx2d.getImageData(0, 0, level_width, level_height).data;

			for (var y = 0, index = 0; y < level_height; y++) {
				for (var x = 0; x < level_width; x++, index++) {
					var color_key =
						((pixels[index * 4] >> 4) << 8) +
						((pixels[index * 4 + 1] >> 4) << 4) +
						(pixels[index * 4 + 2] >> 4);

					if (color_key !== 0) {
						var tile = level_data[index] =
							color_key === 0x888
								? random_int(0, 5) < 4 ? 8 : random_int(8, 17)
								: array_rand([1, 1, 1, 1, 1, 3, 3, 2, 5, 5, 5, 5, 5, 5, 7, 7, 6]);

						if (tile > 7) {
							push_block(x * 8, y * 8, 4, tile - 1);
						} else if (tile > 0) {
							push_floor(x * 8, y * 8, tile - 1);

							if (random_int(0, 16 - id * 2) === 0) {
								new entity_spider_t(x * 8, 0, y * 8, 5, 27);
							} else if (random_int(0, 100) === 0) {
								new entity_health_t(x * 8, 0, y * 8, 5, 31);
							}
						}

						if (color_key === 0x00f) {
							level_data[index] = 8;
							new entity_cpu_t(x * 8, 0, y * 8, 0, 18);
							attract_cpu_positions.push({x: x * 8, z: y * 8});
							cpus_total++;
						}

						if (color_key === 0xf00) {
							new entity_sentry_t(x * 8, 0, y * 8, 5, 32);
						}

						if (color_key === 0x0f0) {
							entity_player = new entity_player_t(x * 8, 0, y * 8, 5, 18);
						}
					}
				}
			}

			// Clear spiders spawned directly on top of player start
			if (entity_player) {
				for (var i = 0; i < entities.length; i++) {
					var e = entities[i];
					if (
						e instanceof entity_spider_t &&
						_math.abs(e.x - entity_player.x) < 64 &&
						_math.abs(e.z - entity_player.z) < 64
					) {
						entities_to_kill.push(e);
					}
				}
			}

			// Compute scenic camera focus inside the nearest multi-rack server hall for live title backdrop
			if (entity_player) {
				attract_focus_x = entity_player.x;
				attract_focus_z = entity_player.z;
				if (attract_cpu_positions.length > 0) {
					var nearest = attract_cpu_positions[0];
					var bestDist = Infinity;
					for (var k = 0; k < attract_cpu_positions.length; k++) {
						var cp = attract_cpu_positions[k];
						var d2 = (cp.x - entity_player.x) * (cp.x - entity_player.x) + (cp.z - entity_player.z) * (cp.z - entity_player.z);
						if (d2 < bestDist) {
							bestDist = d2;
							nearest = cp;
						}
					}
					// Frame the open server hall right beside the pulsing blue CPU rack
					attract_focus_x = nearest.x + 28;
					attract_focus_z = nearest.z;
				}
			}

			// Immediately place camera within clear fog range so frame 1 is richly lit (never black)
			if (game_mode === 'title') {
				camera_x = -attract_focus_x;
				camera_y = 0;
				camera_z = -attract_focus_z;
			} else if (entity_player) {
				camera_x = -entity_player.x;
				camera_y = -18;
				camera_z = -entity_player.z - 8;
			}

			level_num_verts = num_verts;
			level_loaded = true;
			sync_hud();

			if (showNotice) {
				terminal_show_notice(
					'扇区 0' + id + ' 链路接入 · 正在扫描离线核心节点...__\n' +
					'检测到 ' + cpus_total + ' 个失联节点，请贴近蓝光机柜执行重启'
				);
			}

			if (callback) callback();
		});
	}

	function reload_level() {
		load_level(current_level, true);
	}

	function start_game() {
		ensure_audio_unlocked();
		if (c) c.style.opacity = '1';
		if (startOverlayEl) startOverlayEl.classList.add('hidden');
		if (victoryOverlayEl) victoryOverlayEl.classList.remove('open');
		set_help_open(false);

		var wasTitle = game_mode === 'title';
		game_mode = 'playing';

		if (wasTitle && level_loaded && current_level === 1 && entity_player && !entity_player._dead) {
			camera_x = -entity_player.x;
			camera_y = -18;
			camera_z = -entity_player.z - 8;
			sync_hud();
			terminal_show_notice(
				'外骨骼神经链路已上线 · 扇区 01\n' +
				'已定位 ' + cpus_total + ' 个离线核心节点，清除失控哨兵并手动重启'
			);
		} else {
			current_level = 1;
			load_level(1, true);
		}
		return get_showcase_state();
	}

	function restart_game() {
		ensure_audio_unlocked();
		clear_input_state();
		clearTimeout(reload_timeout_id);
		if (c) c.style.opacity = '1';
		if (startOverlayEl) startOverlayEl.classList.add('hidden');
		if (victoryOverlayEl) victoryOverlayEl.classList.remove('open');
		set_help_open(false);
		game_mode = 'playing';
		current_level = 1;
		load_level(1, true);
		return get_showcase_state();
	}

	function spawn_title_sparks() {
		var ox = attract_focus_x + (_math.random() - 0.5) * 32;
		var oz = attract_focus_z + (_math.random() - 0.5) * 20;
		for (var i = 0; i < 5; i++) {
			var p = new entity_particle_t(ox, 4, oz, 1, 30);
			p.vx = (_math.random() - 0.5) * 96;
			p.vy = 32 + _math.random() * 72;
			p.vz = (_math.random() - 0.5) * 96;
		}
	}

	function game_tick() {
		var time_now = performance.now();
		time_elapsed = _math.min(0.05, _math.max(0.001, (time_now - time_last) / 1000));
		time_last = time_now;
		frame_count++;

		if (texture_loaded && level_loaded) {
			renderer_prepare_frame();

			for (var i = 0, e1, e2; i < entities.length; i++) {
				e1 = entities[i];
				if (e1._dead) continue;
				e1._update();

				for (var j = i + 1; j < entities.length; j++) {
					e2 = entities[j];
					if (e2._dead) continue;
					if (!(
						e1.x >= e2.x + 9 ||
						e1.x + 9 <= e2.x ||
						e1.z >= e2.z + 9 ||
						e1.z + 9 <= e2.z
					)) {
						e1._check(e2);
						e2._check(e1);
					}
				}
				e1._render();
			}

			if (game_mode === 'title') {
				title_time += time_elapsed;
				title_spark_timer -= time_elapsed;
				if (title_spark_timer <= 0) {
					title_spark_timer = 0.55;
					spawn_title_sparks();
				}

				// Orbit smoothly inside the cyber server hall with vibrant multi-color dynamic point lights
				var targetCamX = -attract_focus_x + _math.sin(title_time * 0.46) * 14;
				var targetCamY = 0 + _math.sin(title_time * 0.6) * 1.2;
				var targetCamZ = -attract_focus_z + _math.cos(title_time * 0.38) * 10;
				camera_x = camera_x * 0.94 + targetCamX * 0.06;
				camera_y = camera_y * 0.94 + targetCamY * 0.06;
				camera_z = camera_z * 0.94 + targetCamZ * 0.06;

				// Sweeping crimson security beacon + pulsing cyan server arc + warm reactor glow
				var sweepX = attract_focus_x + _math.cos(title_time * 1.15) * 24;
				var sweepZ = attract_focus_z + _math.sin(title_time * 1.15) * 18;
				push_light(sweepX, 6, sweepZ, 1.5, 0.25, 0.16, 0.026);

				var arcPulse = 0.018 + _math.abs(_math.sin(title_time * 5.2)) * 0.012;
				push_light(attract_focus_x - 16, 7, attract_focus_z + 4, 0.28, 0.88, 1.45, arcPulse);

				var warmX = attract_focus_x + _math.sin(title_time * 0.85) * 20;
				var warmZ = attract_focus_z + _math.cos(title_time * 0.85) * 14;
				push_light(warmX, 6, warmZ, 1.25, 0.68, 0.18, 0.028);
			} else if (entity_player) {
				camera_x = camera_x * 0.92 - entity_player.x * 0.08;
				camera_y = camera_y * 0.92 - entity_player.y * 0.08;
				camera_z = camera_z * 0.92 - entity_player.z * 0.08;
			}

			camera_shake *= 0.9;
			camera_x += camera_shake * (_math.random() - 0.5);
			camera_z += camera_shake * (_math.random() - 0.5);

			renderer_end_frame();

			if (entities_to_kill.length > 0) {
				entities = entities.filter(function (entity) {
					return entities_to_kill.indexOf(entity) === -1;
				});
				entities_to_kill = [];
			}
		}

		requestAnimationFrame(game_tick);
	}

	// =========================================================================
	// Input & UI Event Bindings (zero pointer-lock, zero storage)
	// =========================================================================
	function is_ui_event(ev) {
		var target = ev.target;
		if (!target || typeof target.closest !== 'function') return false;
		return Boolean(
			target.closest('#hud-bar') ||
			target.closest('#start-overlay') ||
			target.closest('#victory-overlay') ||
			target.closest('#help-modal')
		);
	}

	function update_mouse_coords(clientX, clientY) {
		var rect = c.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return;
		mouse_x = ((clientX - rect.left) / rect.width) * c.width;
		mouse_y = ((clientY - rect.top) / rect.height) * c.height;
		has_mouse_moved = true;
	}

	_document.addEventListener('keydown', function (ev) {
		if (ev.key === 'Escape' && help_open) {
			set_help_open(false);
			ev.preventDefault();
			return;
		}
		if (game_mode === 'title' && (ev.key === 'Enter' || ev.key === ' ')) {
			start_game();
			ev.preventDefault();
			return;
		}
		if (!help_open && (ev.key === 'm' || ev.key === 'M')) {
			toggle_mute();
			return;
		}
		if (!help_open && (ev.key === 'r' || ev.key === 'R') && game_mode !== 'title') {
			restart_game();
			return;
		}
		if (help_open || game_mode !== 'playing') return;

		var code = ev.keyCode;
		code = key_convert[code] || code;
		if (keys[code] !== udef) {
			keys[code] = 1;
			ev.preventDefault();
		}
	});

	_document.addEventListener('keyup', function (ev) {
		var code = ev.keyCode;
		code = key_convert[code] || code;
		if (keys[code] !== udef) {
			keys[code] = 0;
			ev.preventDefault();
		}
	});

	_document.addEventListener('mousemove', function (ev) {
		update_mouse_coords(ev.clientX, ev.clientY);
	});

	_document.addEventListener('mousedown', function (ev) {
		if (is_ui_event(ev) || help_open || game_mode !== 'playing') return;
		if (ev.button !== 0) return;
		ensure_audio_unlocked();
		update_mouse_coords(ev.clientX, ev.clientY);
		keys[key_shoot] = 1;
		ev.preventDefault();
	});

	_document.addEventListener('mouseup', function () {
		keys[key_shoot] = 0;
	});

	// Mobile touch support on canvas
	c.addEventListener('touchstart', function (ev) {
		if (game_mode !== 'playing' || help_open) return;
		ensure_audio_unlocked();
		var touch = ev.touches[0];
		if (!touch) return;
		touch_active = true;
		update_mouse_coords(touch.clientX, touch.clientY);
		if (entity_player) {
			var pScreen = project_world_to_canvas(entity_player.x + 3, entity_player.y + 3, entity_player.z + 3);
			var dx = mouse_x - pScreen.x;
			var dy = mouse_y - pScreen.y;
			var len = _math.sqrt(dx * dx + dy * dy) || 1;
			touch_move_x = dx / len;
			touch_move_z = dy / len;
		}
		ev.preventDefault();
	}, {passive: false});

	c.addEventListener('touchmove', function (ev) {
		if (!touch_active || game_mode !== 'playing' || help_open) return;
		var touch = ev.touches[0];
		if (!touch) return;
		update_mouse_coords(touch.clientX, touch.clientY);
		if (entity_player) {
			var pScreen = project_world_to_canvas(entity_player.x + 3, entity_player.y + 3, entity_player.z + 3);
			var dx = mouse_x - pScreen.x;
			var dy = mouse_y - pScreen.y;
			var len = _math.sqrt(dx * dx + dy * dy) || 1;
			touch_move_x = dx / len;
			touch_move_z = dy / len;
		}
		ev.preventDefault();
	}, {passive: false});

	c.addEventListener('touchend', function () {
		touch_active = false;
		touch_move_x = 0;
		touch_move_z = 0;
	});

	_window.addEventListener('blur', clear_input_state);
	_window.addEventListener('resize', resize_canvas);

	if (btnStartEl) {
		btnStartEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			start_game();
		});
	}

	if (btnVictoryRestartEl) {
		btnVictoryRestartEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			restart_game();
		});
	}

	if (btnMuteEl) {
		btnMuteEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			toggle_mute();
		});
	}

	if (btnRestartEl) {
		btnRestartEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			restart_game();
		});
	}

	if (btnHelpEl) {
		btnHelpEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			set_help_open(!help_open);
		});
	}

	if (btnHelpCloseEl) {
		btnHelpCloseEl.addEventListener('click', function (ev) {
			ev.stopPropagation();
			set_help_open(false);
		});
	}

	if (helpModalEl) {
		helpModalEl.addEventListener('click', function (ev) {
			if (ev.target === helpModalEl) {
				set_help_open(false);
			}
		});
	}

	if (hudBarEl) {
		hudBarEl.addEventListener('mousedown', function (ev) {
			ev.stopPropagation();
		});
	}

	// =========================================================================
	// Automation & Verification API
	// =========================================================================
	function get_showcase_state() {
		var enemies = 0;
		for (var i = 0; i < entities.length; i++) {
			if (entities[i] instanceof entity_spider_t || entities[i] instanceof entity_sentry_t) {
				enemies++;
			}
		}
		return {
			mode: game_mode,
			started: game_mode !== 'title',
			level: current_level,
			totalLevels: total_levels,
			cpusRebooted: cpus_rebooted,
			cpusTotal: cpus_total,
			health: entity_player ? _math.max(0, entity_player.h) : 0,
			maxHealth: 5,
			muted: audio_muted,
			audioReady: audio_initialized,
			audioState: audio_ctx ? audio_ctx.state : 'idle',
			helpOpen: help_open,
			player: entity_player
				? {
					x: _math.round(entity_player.x * 100) / 100,
					y: _math.round(entity_player.y * 100) / 100,
					z: _math.round(entity_player.z * 100) / 100,
					vx: _math.round(entity_player.vx * 100) / 100,
					vz: _math.round(entity_player.vz * 100) / 100,
					alive: !entity_player._dead
				}
				: null,
			enemiesRemaining: enemies,
			lightsCount: last_frame_lights,
			frameCount: frame_count,
			canvasSize: {
				width: c ? c.width : 0,
				height: c ? c.height : 0,
				clientWidth: c ? c.clientWidth : 0,
				clientHeight: c ? c.clientHeight : 0
			},
			webglActive: webgl_active
		};
	}

	_window.__underrunShowcase = {
		getState: get_showcase_state,
		startGame: start_game,
		toggleMute: toggle_mute,
		restart: restart_game
	};

	// =========================================================================
	// Boot: immediately initialize WebGL and render live 3D server-room backdrop
	// =========================================================================
	function boot() {
		sync_hud();
		if (!renderer_init()) return;

		load_image('q2', function () {
			renderer_bind_image(this);
			texture_loaded = true;
			load_level(1, false, function () {
				if (!loop_running) {
					loop_running = true;
					time_last = performance.now();
					requestAnimationFrame(game_tick);
				}
			});
		});
	}

	boot();
})();
