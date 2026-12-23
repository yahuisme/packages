// One committed snapshot for both hardware setup and status. Absolute load
// bypasses libuci's delta search path, including uncommitted CLI changes.
import { cursor } from 'uci';
const u = cursor('/etc/config', '/dev/null', '');
if (!u || !u.load('/etc/config/fan')) exit(1);

function scalar(value) {
	if (type(value) === 'array' && length(value) === 1) value = value[0];
	return type(value) === 'string' ? rtrim(value, '\n') : '';
}

function decimal(value) {
	const text = scalar(value);
	return match(text, /^(0|[1-9][0-9]{0,2})$/) && int(text) <= 255 ? text : 'null';
}

const s = u.get_all('fan', 'settings');
if (s?.['.type'] !== 'fancontrol') exit(1);
const mode = scalar(s.mode), preset = scalar(s.curve_preset);
// Only fixed tokens and decimal numbers cross the shell boundary.
const fields = [mode in ['manual', 'auto'] ? mode : 'unknown',
	preset in ['quiet', 'balanced', 'performance', 'custom'] ? preset : 'unknown',
	decimal(s.manual_pwm)];
if (ARGV[0] === 'apply' && mode === 'auto' && preset === 'custom') {
	const curve = u.get_all('fan', 'custom');
	if (curve?.['.type'] !== 'curve') exit(1);
	for (let i = 1; i <= 5; i++)
		push(fields, decimal(curve[`point${i}_temp`]), decimal(curve[`point${i}_pwm`]));
}
print(join(' ', fields) + '\n');
